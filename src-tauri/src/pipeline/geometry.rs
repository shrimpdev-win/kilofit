use crate::model::{ApiError, Resize, Rules};
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ImageBuffer, metadata::Orientation};
use std::cell::RefCell;

pub type Size = (u32, u32);

pub fn dimensions(w: u32, h: u32, resize: &Resize, prevent: bool) -> Result<Size, ApiError> {
    let invalid = || ApiError::new("invalidSize", "이미지 크기는 양수여야 합니다.");
    if w == 0 || h == 0 {
        return Err(invalid());
    }
    let scaled = |factor: f64| -> Result<Size, ApiError> {
        if !factor.is_finite() || factor <= 0.0 {
            return Err(invalid());
        }
        let f = if prevent { factor.min(1.0) } else { factor };
        Ok((
            (w as f64 * f).round().max(1.0) as u32,
            (h as f64 * f).round().max(1.0) as u32,
        ))
    };
    let result = match *resize {
        Resize::Keep => (w, h),
        Resize::LongEdge { pixels } => scaled(pixels as f64 / w.max(h) as f64)?,
        Resize::Width { pixels } => scaled(pixels as f64 / w as f64)?,
        Resize::Height { pixels } => scaled(pixels as f64 / h as f64)?,
        Resize::Percent { value } => scaled(value / 100.0)?,
        Resize::Fit { width, height } => {
            scaled((width as f64 / w as f64).min(height as f64 / h as f64))?
        }
        Resize::Crop { width, height } => {
            if prevent && (width > w || height > h) {
                return Err(ApiError::new(
                    "holdCrop",
                    "원본이 작아 자르기 목표를 채울 수 없습니다.",
                ));
            }
            (width, height)
        }
        Resize::Pad { width, height } => (width, height),
    };
    if result.0 == 0 || result.1 == 0 {
        return Err(invalid());
    }
    check_canvas(result)?;
    Ok(result)
}

pub fn check_canvas((w, h): Size) -> Result<(), ApiError> {
    if w > 65535 || h > 65535 || u64::from(w) * u64::from(h) > 50_000_000 {
        Err(ApiError::new(
            "memoryLimit",
            "결과 이미지가 메모리 예산을 넘습니다.",
        ))
    } else {
        Ok(())
    }
}
pub fn orient_size((w, h): Size, o: Orientation) -> Size {
    if o.to_exif() >= 5 { (h, w) } else { (w, h) }
}

/// Convolution buffers a worker may keep between images. The job budget only
/// covers work in progress, so larger buffers are released immediately.
const RETAINED_RESIZER_BYTES: usize = 4 << 20;

fn with_resizer<T>(action: impl FnOnce(&mut Resizer) -> T) -> T {
    thread_local! {
        static RESIZER: RefCell<Resizer> = RefCell::new(Resizer::new());
    }
    RESIZER.with_borrow_mut(|resizer| {
        let result = action(resizer);
        if resizer.size_of_internal_buffers() > RETAINED_RESIZER_BYTES {
            resizer.reset_internal_buffers();
        }
        result
    })
}

pub fn resample(
    input: DynamicImage,
    size: Size,
    filter: &str,
    crop: bool,
) -> Result<DynamicImage, ApiError> {
    check_canvas(size)?;
    if (input.width(), input.height()) == size {
        return Ok(input);
    }
    let kind = match filter {
        "bilinear" => FilterType::Bilinear,
        "catmullRom" => FilterType::CatmullRom,
        "lanczos3" => FilterType::Lanczos3,
        _ => {
            return Err(ApiError::new(
                "invalidFilter",
                "지원하지 않는 리샘플링 필터입니다.",
            ));
        }
    };
    let mut options = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(kind))
        .use_alpha(true);
    if crop {
        options = options.fit_into_destination(Some((0.5, 0.5)));
    }
    let color = input.color();
    let linear_color = match (color.channel_count(), color.has_alpha()) {
        (1, _) => image::ColorType::L16,
        (2, true) => image::ColorType::La16,
        (3, _) => image::ColorType::Rgb16,
        _ => image::ColorType::Rgba16,
    };
    static MAPPER: std::sync::OnceLock<fast_image_resize::PixelComponentMapper> =
        std::sync::OnceLock::new();
    let mapper = MAPPER.get_or_init(fast_image_resize::create_srgb_mapper);
    let mut linear = DynamicImage::new(input.width(), input.height(), linear_color);
    mapper
        .forward_map(&input, &mut linear)
        .map_err(|e| ApiError::new("colorProfile", e.to_string()))?;
    drop(input);
    let mut filtered = DynamicImage::new(size.0, size.1, linear_color);
    with_resizer(|resizer| resizer.resize(&linear, &mut filtered, Some(&options)))
        .map_err(|e| ApiError::new("resizeFailed", e.to_string()))?;
    drop(linear);
    let mut output = DynamicImage::new(size.0, size.1, color);
    mapper
        .backward_map(&filtered, &mut output)
        .map_err(|e| ApiError::new("colorProfile", e.to_string()))?;
    Ok(output)
}

pub fn finish(
    input: DynamicImage,
    oriented: Size,
    size: Size,
    o: Orientation,
    rules: &Rules,
) -> Result<DynamicImage, ApiError> {
    let inside = if matches!(rules.resize, Resize::Pad { .. }) {
        dimensions(
            oriented.0,
            oriented.1,
            &Resize::Fit {
                width: size.0,
                height: size.1,
            },
            rules.prevent_upscale,
        )?
    } else {
        size
    };
    let mut image = resample(
        input,
        orient_size(inside, o),
        &rules.filter,
        matches!(rules.resize, Resize::Crop { .. }),
    )?;
    image.apply_orientation(o);
    if inside != size {
        let x = i64::from((size.0 - inside.0) / 2);
        let y = i64::from((size.1 - inside.1) / 2);
        let [r, g, b] = rules.background_rgb;
        let deep = image.color().bits_per_pixel() / image.color().channel_count() as u16 > 8;
        // An opaque image on an opaque background needs no alpha channel.
        macro_rules! pad {
            ($pixel:expr, $convert:ident, $variant:ident) => {{
                let mut canvas = ImageBuffer::from_pixel(size.0, size.1, $pixel);
                image::imageops::replace(&mut canvas, &image.$convert(), x, y);
                DynamicImage::$variant(canvas)
            }};
        }
        let wide = |v: u8| u16::from(v) * 257;
        image = match (deep, image.color().has_alpha()) {
            (false, false) => pad!(image::Rgb([r, g, b]), into_rgb8, ImageRgb8),
            (false, true) => pad!(image::Rgba([r, g, b, 255]), into_rgba8, ImageRgba8),
            (true, false) => pad!(image::Rgb([r, g, b].map(wide)), into_rgb16, ImageRgb16),
            (true, true) => {
                pad!(
                    image::Rgba([r, g, b, 255].map(wide)),
                    into_rgba16,
                    ImageRgba16
                )
            }
        };
    }
    Ok(image)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ColorType;

    fn pad_rules() -> Rules {
        serde_json::from_value(serde_json::json!({
            "resize":{"kind":"pad","width":8,"height":8},
            "preventUpscale":true,"filter":"lanczos3","format":"png",
            "compression":{"kind":"lossless"},"metadata":"strip",
            "backgroundRgb":[10,20,30],"guardGrowth":false
        }))
        .unwrap()
    }

    #[test]
    fn padding_keeps_opaque_images_free_of_an_alpha_channel() {
        for (input, expected) in [
            (DynamicImage::new_rgb8(4, 2), ColorType::Rgb8),
            (DynamicImage::new_luma8(4, 2), ColorType::Rgb8),
            (DynamicImage::new_rgba8(4, 2), ColorType::Rgba8),
            (DynamicImage::new_rgb16(4, 2), ColorType::Rgb16),
            (DynamicImage::new_rgba16(4, 2), ColorType::Rgba16),
        ] {
            let source = input.color();
            let out = finish(
                input,
                (4, 2),
                (8, 8),
                Orientation::NoTransforms,
                &pad_rules(),
            )
            .unwrap();
            assert_eq!(out.color(), expected, "{source:?}");
            assert_eq!((out.width(), out.height()), (8, 8));
            let corner = out.to_rgba8().get_pixel(0, 0).0;
            assert_eq!(corner, [10, 20, 30, 255], "{source:?}");
            // The inner image is copied as is, including its transparency.
            let alpha = if source.has_alpha() { 0 } else { 255 };
            assert_eq!(out.to_rgba8().get_pixel(3, 3).0, [0, 0, 0, alpha]);
        }
    }

    #[test]
    fn a_reused_resizer_matches_a_fresh_one_and_drops_large_buffers() {
        let photo = DynamicImage::ImageRgb8(image::RgbImage::from_fn(640, 480, |x, y| {
            image::Rgb([x as u8, y as u8, (x ^ y) as u8])
        }));
        let fresh = {
            let photo = photo.clone();
            std::thread::spawn(move || resample(photo, (320, 200), "lanczos3", false).unwrap())
                .join()
                .unwrap()
        };
        // A different filter and size must not leak into the next image.
        resample(photo.clone(), (33, 470), "bilinear", false).unwrap();
        let reused = resample(photo, (320, 200), "lanczos3", false).unwrap();
        assert_eq!(fresh.as_bytes(), reused.as_bytes());
        resample(
            DynamicImage::new_rgb8(3000, 2000),
            (1000, 1999),
            "bilinear",
            false,
        )
        .unwrap();
        let retained = with_resizer(|resizer| resizer.size_of_internal_buffers());
        assert!(retained <= RETAINED_RESIZER_BYTES, "{retained}");
    }
}
