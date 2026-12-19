mod geometry;
mod metadata;

use crate::model::{ApiError, Compression, Estimate, Resize, Rules};
pub use geometry::dimensions;
use geometry::{Size, finish, orient_size};
use image::{
    DynamicImage, GrayImage, ImageDecoder, ImageFormat, ImageReader, RgbImage,
    codecs::png::{CompressionType, FilterType, PngEncoder},
    metadata::Orientation,
};
use img_parts::Bytes;
use metadata::SourceMetadata;
use moxcms::{ColorProfile, Layout, TransformOptions};
use std::{
    fs::File,
    io::{Cursor, Read},
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    sync::OnceLock,
};

pub struct Converted {
    pub bytes: Vec<u8>,
    pub estimate: Estimate,
    pub min_tried_bytes: Option<u64>,
}
fn codec(e: impl std::fmt::Display) -> ApiError {
    ApiError::new("codecError", e.to_string())
}
fn memory() -> ApiError {
    ApiError::new(
        "memoryLimit",
        "이미지 처리에 필요한 메모리가 한도를 초과합니다.",
    )
}
fn canceled() -> ApiError {
    ApiError::new("canceled", "변환을 취소했습니다.")
}
fn isolated<T>(action: impl FnOnce() -> Result<T, ApiError>) -> Result<T, ApiError> {
    catch_unwind(AssertUnwindSafe(action))
        .map_err(|_| ApiError::new("decodePanic", "이 이미지의 처리 중 예외가 발생했습니다."))?
}

struct Source {
    bytes: Bytes,
    format: ImageFormat,
    size: Size,
    meta: SourceMetadata,
}
fn fmt_name(f: ImageFormat) -> &'static str {
    match f {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::WebP => "webp",
        ImageFormat::Png => "png",
        _ => "unknown",
    }
}
impl Source {
    fn read(path: &Path, policy: &str) -> Result<Self, ApiError> {
        const MAX_FILE: u64 = 96 << 20;
        let f = File::open(path).map_err(codec)?;
        let length = f.metadata().map_err(codec)?.len();
        if length > MAX_FILE {
            return Err(memory());
        }
        let mut buffer = Vec::with_capacity(length as usize);
        f.take(MAX_FILE + 1)
            .read_to_end(&mut buffer)
            .map_err(codec)?;
        if buffer.len() as u64 > MAX_FILE {
            return Err(memory());
        }
        Self::from_bytes(buffer.into(), policy)
    }
    fn from_bytes(bytes: Bytes, policy: &str) -> Result<Self, ApiError> {
        let format = image::guess_format(&bytes).map_err(codec)?;
        if !matches!(
            format,
            ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP
        ) {
            return Err(codec("지원하지 않는 파일 형식입니다."));
        }
        let size = ImageReader::with_format(Cursor::new(&bytes[..]), format)
            .into_dimensions()
            .map_err(codec)?;
        if size.0 == 0 || size.1 == 0 || u64::from(size.0) * u64::from(size.1) > 110_000_000 {
            return Err(memory());
        }
        let meta = SourceMetadata::parse(&bytes, policy)?;
        Ok(Self {
            bytes,
            format,
            size,
            meta,
        })
    }
    fn oriented_size(&self) -> Size {
        orient_size(self.size, self.meta.orientation)
    }

    /// `preview` permits a reduced JPEG decode for smaller photos too, as long
    /// as twice the requested resolution remains for the resampler.
    fn decode(
        &self,
        desired: Size,
        crop: bool,
        preview: bool,
    ) -> Result<(DynamicImage, bool), ApiError> {
        let desired = orient_size(desired, self.meta.orientation);
        let scaled = (self.format == ImageFormat::Jpeg)
            .then(|| reduced_jpeg_size(self.size, desired, crop, preview))
            .flatten();
        match self.decode_at(scaled) {
            // The reduced decoder rejects some truncated files that the full
            // decoder repairs. Only previews below the size that always needs
            // it may start over with a full raster.
            Err(_) if scaled.is_some() && !needs_reduction(self.size) => self.decode_at(None),
            result => result,
        }
    }
    fn decode_at(&self, scaled: Option<Size>) -> Result<(DynamicImage, bool), ApiError> {
        let mut reader = ImageReader::with_format(Cursor::new(&self.bytes[..]), self.format);
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(300 << 20);
        reader.limits(limits);
        let mut decoder = reader.into_decoder().map_err(codec)?;
        let profile = decoder.icc_profile().map_err(codec)?;
        if profile.as_ref().is_some_and(|p| p.len() > 8 << 20) {
            return Err(memory());
        }
        let mut img = if let Some((sw, sh)) = scaled {
            let mut dec = jpeg_decoder::Decoder::new(Cursor::new(&self.bytes[..]));
            dec.set_max_decoding_buffer_size(240 << 20);
            // The decoder selects a scale when either dimension fits. Only
            // compare the long axis, so a one-pixel edge cannot select 1/8.
            let request = if self.size.0 >= self.size.1 {
                (sw as u16, u16::MAX)
            } else {
                (u16::MAX, sh as u16)
            };
            let (w, h) = dec.scale(request.0, request.1).map_err(codec)?;
            let (w, h) = (w as u32, h as u32);
            let info = dec.info().ok_or_else(|| codec("JPEG 헤더가 없습니다."))?;
            if info.coding_process == jpeg_decoder::CodingProcess::Lossless {
                return Err(codec("무손실 JPEG는 축소 IDCT로 처리할 수 없습니다."));
            }
            let pf = info.pixel_format;
            match pf {
                // The full decoder converts both CMYK and YCCK into RGB.
                jpeg_decoder::PixelFormat::CMYK32 => {
                    drop(dec);
                    decode_full(decoder)?
                }
                jpeg_decoder::PixelFormat::L8 | jpeg_decoder::PixelFormat::RGB24 => {
                    drop(decoder);
                    if u64::from(w) * u64::from(h) > 30_000_000 {
                        return Err(memory());
                    }
                    let raw = dec.decode().map_err(codec)?;
                    if pf == jpeg_decoder::PixelFormat::L8 {
                        DynamicImage::ImageLuma8(GrayImage::from_raw(w, h, raw).ok_or_else(memory)?)
                    } else {
                        DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, raw).ok_or_else(memory)?)
                    }
                }
                _ => return Err(codec("지원하지 않는 대형 JPEG 색공간입니다.")),
            }
        } else {
            decode_full(decoder)?
        };
        if let Some(icc) = profile {
            let prof = ColorProfile::new_from_slice(&icc)
                .map_err(|e| ApiError::new("colorProfile", e.to_string()))?;
            if prof.color_space == moxcms::DataColorSpace::Gray {
                normalize_gray(&mut img, &prof)?;
                return Ok((img, true));
            }
            if prof.color_space != moxcms::DataColorSpace::Rgb {
                return Err(ApiError::new(
                    "colorProfile",
                    "이 색 프로필의 색공간을 변환할 수 없습니다.",
                ));
            }
            let srgb = ColorProfile::new_srgb();
            if let DynamicImage::ImageRgb8(mut rgb) = img {
                let transform = prof
                    .create_transform_8bit(
                        Layout::Rgb,
                        &srgb,
                        Layout::Rgb,
                        TransformOptions::default(),
                    )
                    .map_err(codec)?;
                let mut row = vec![0; rgb.width() as usize * 3];
                for pixels in rgb.as_mut().chunks_exact_mut(row.len()) {
                    transform.transform(pixels, &mut row).map_err(codec)?;
                    pixels.copy_from_slice(&row);
                }
                return Ok((DynamicImage::ImageRgb8(rgb), true));
            }
            if img.color().bits_per_pixel() > 8 * u16::from(img.color().channel_count()) {
                let transform = prof
                    .create_transform_16bit(
                        Layout::Rgba,
                        &srgb,
                        Layout::Rgba,
                        TransformOptions::default(),
                    )
                    .map_err(codec)?;
                let mut rgba = img.into_rgba16();
                let width = rgba.width();
                transform_rows(rgba.as_mut(), width as usize, 4, 3, |src, dst| {
                    transform.transform(src, dst)
                })?;
                return Ok((DynamicImage::ImageRgba16(rgba), true));
            }
            let transform = prof
                .create_transform_8bit(
                    Layout::Rgba,
                    &srgb,
                    Layout::Rgba,
                    TransformOptions::default(),
                )
                .map_err(codec)?;
            let mut rgba = img.into_rgba8();
            let width = rgba.width();
            transform_rows(rgba.as_mut(), width as usize, 4, 3, |src, dst| {
                transform.transform(src, dst)
            })?;
            img = DynamicImage::ImageRgba8(rgba);
            Ok((img, true))
        } else {
            Ok((img, false))
        }
    }
}

fn decode_full(decoder: impl ImageDecoder) -> Result<DynamicImage, ApiError> {
    if decoder.total_bytes() > 200 << 20 {
        return Err(memory());
    }
    DynamicImage::from_decoder(decoder).map_err(codec)
}

fn normalize_gray(img: &mut DynamicImage, profile: &ColorProfile) -> Result<(), ApiError> {
    let mut dst = ColorProfile::new_gray_with_gamma(1.0);
    dst.gray_trc = ColorProfile::new_srgb().red_trc;
    let layout = if img.color().has_alpha() {
        Layout::GrayAlpha
    } else {
        Layout::Gray
    };
    let channels = usize::from(img.color().channel_count());
    let width = img.width() as usize;
    let convert8 = |pixels: &mut [u8]| {
        let xform = profile
            .create_transform_8bit(layout, &dst, layout, TransformOptions::default())
            .map_err(codec)?;
        transform_rows(pixels, width, channels, 1, |src, out| {
            xform.transform(src, out)
        })
    };
    let convert16 = |pixels: &mut [u16]| {
        let xform = profile
            .create_transform_16bit(layout, &dst, layout, TransformOptions::default())
            .map_err(codec)?;
        transform_rows(pixels, width, channels, 1, |src, out| {
            xform.transform(src, out)
        })
    };
    match img {
        DynamicImage::ImageLuma8(im) => convert8(im.as_mut()),
        DynamicImage::ImageLumaA8(im) => convert8(im.as_mut()),
        DynamicImage::ImageLuma16(im) => convert16(im.as_mut()),
        DynamicImage::ImageLumaA16(im) => convert16(im.as_mut()),
        _ => Err(ApiError::new(
            "colorProfile",
            "회색조 프로필과 이미지 채널이 일치하지 않습니다.",
        )),
    }
}

fn transform_rows<T: Default + Copy>(
    buffer: &mut [T],
    width: usize,
    channels: usize,
    color_channels: usize,
    transform: impl Fn(&[T], &mut [T]) -> Result<(), moxcms::CmsError>,
) -> Result<(), ApiError> {
    let mut row = vec![T::default(); width * channels];
    for pixels in buffer.chunks_exact_mut(row.len()) {
        transform(pixels, &mut row).map_err(codec)?;
        for (dst, src) in pixels
            .chunks_exact_mut(channels)
            .zip(row.chunks_exact(channels))
        {
            dst[..color_channels].copy_from_slice(&src[..color_channels]);
        }
    }
    Ok(())
}

/// The raster an encoder consumes. JPEG background compositing and channel
/// conversion run once here instead of once per quality candidate.
enum Prepared<'a> {
    Borrowed(&'a DynamicImage),
    Owned(DynamicImage),
}
impl std::ops::Deref for Prepared<'_> {
    type Target = DynamicImage;
    fn deref(&self) -> &DynamicImage {
        match self {
            Self::Borrowed(image) => image,
            Self::Owned(image) => image,
        }
    }
}

fn prepare<'a>(img: &'a DynamicImage, format: &str, lossy: bool, bg: [u8; 3]) -> Prepared<'a> {
    let alpha = img.color().has_alpha();
    match (format, img) {
        ("jpeg", DynamicImage::ImageRgb8(_) | DynamicImage::ImageLuma8(_)) => {
            Prepared::Borrowed(img)
        }
        ("jpeg", _) if alpha => Prepared::Owned(DynamicImage::ImageRgb8(composite(img, bg))),
        ("jpeg", _) => Prepared::Owned(DynamicImage::ImageRgb8(img.to_rgb8())),
        ("webp", DynamicImage::ImageRgb8(_) | DynamicImage::ImageRgba8(_)) => {
            Prepared::Borrowed(img)
        }
        ("webp", _) if lossy && alpha => Prepared::Owned(DynamicImage::ImageRgba8(img.to_rgba8())),
        ("webp", _) if lossy => Prepared::Owned(DynamicImage::ImageRgb8(img.to_rgb8())),
        _ => Prepared::Borrowed(img),
    }
}

/// Blends transparent pixels onto the background in linear light.
fn composite(img: &DynamicImage, bg: [u8; 3]) -> RgbImage {
    static TO_LINEAR: OnceLock<[f64; 256]> = OnceLock::new();
    let lut = TO_LINEAR.get_or_init(|| {
        std::array::from_fn(|i| {
            let n = i as f64 / 255.;
            if n <= 0.04045 {
                n / 12.92
            } else {
                ((n + 0.055) / 1.055).powf(2.4)
            }
        })
    });
    let converted;
    let pixels = match img {
        DynamicImage::ImageRgba8(pixels) => pixels,
        _ => {
            converted = img.to_rgba8();
            &converted
        }
    };
    let mut rgb = RgbImage::new(img.width(), img.height());
    for (dst, src) in rgb.pixels_mut().zip(pixels.pixels()) {
        let alpha = src[3];
        if alpha == 255 {
            dst.0.copy_from_slice(&src.0[..3]);
            continue;
        }
        if alpha == 0 {
            dst.0 = bg;
            continue;
        }
        let a = f64::from(alpha) / 255.;
        for i in 0..3 {
            let n = lut[src[i] as usize] * a + lut[bg[i] as usize] * (1. - a);
            let s = if n <= 0.0031308 {
                12.92 * n
            } else {
                1.055 * n.powf(1. / 2.4) - 0.055
            };
            dst[i] = (255. * s).round() as u8;
        }
    }
    rgb
}

/// Encodes a raster returned by `prepare` for the same format.
fn encode(img: &DynamicImage, format: &str, quality: Option<u8>) -> Result<Vec<u8>, ApiError> {
    let mut out = vec![];
    match format {
        "jpeg" => {
            let width = img.width().try_into().map_err(codec)?;
            let height = img.height().try_into().map_err(codec)?;
            let (pixels, color) = match img {
                DynamicImage::ImageRgb8(rgb) => (rgb.as_raw(), jpeg_encoder::ColorType::Rgb),
                DynamicImage::ImageLuma8(luma) => (luma.as_raw(), jpeg_encoder::ColorType::Luma),
                _ => return Err(codec("JPEG로 저장할 수 없는 채널 구성입니다.")),
            };
            jpeg_encoder::Encoder::new(&mut out, quality.unwrap_or(85))
                .encode(pixels, width, height, color)
                .map_err(codec)?;
        }
        "png" => img
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(codec)?,
        "webp" => {
            if let Some(q) = quality {
                #[cfg(feature = "lossy-webp")]
                {
                    let (width, height) = (img.width(), img.height());
                    let encoder = match img {
                        DynamicImage::ImageRgb8(rgb) => {
                            webp::Encoder::from_rgb(rgb.as_raw(), width, height)
                        }
                        DynamicImage::ImageRgba8(rgba) => {
                            webp::Encoder::from_rgba(rgba.as_raw(), width, height)
                        }
                        _ => return Err(codec("WebP로 저장할 수 없는 채널 구성입니다.")),
                    };
                    out = encoder
                        .encode_simple(false, q as f32)
                        .map_err(|e| codec(format!("{e:?}")))?
                        .to_vec();
                }
                #[cfg(not(feature = "lossy-webp"))]
                {
                    let _ = q;
                    return Err(codec("손실 WebP 인코더를 사용할 수 없습니다."));
                }
            } else {
                img.write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
                    .map_err(codec)?;
            }
        }
        _ => return Err(codec("출력할 수 없는 포맷입니다.")),
    }
    Ok(out)
}

struct Candidate {
    bytes: Vec<u8>,
    quality: Option<u8>,
}
/// Finds the best quality whose size is at most `max`. `overhead` is the
/// constant number of bytes the metadata will add to every candidate.
fn search(
    max: u64,
    overhead: u64,
    lossy: bool,
    mut trial: impl FnMut(Option<u8>) -> Result<Vec<u8>, ApiError>,
    lowest: &mut Option<u64>,
) -> Result<Option<Candidate>, ApiError> {
    let mut best = None;
    let mut lo = 40;
    let mut hi = 95;
    for i in 0..7 {
        let q = match i {
            0 => 95,
            1 => 40,
            _ => (lo + hi) / 2,
        };
        let quality = lossy.then_some(q);
        let bytes = trial(quality)?;
        let n = bytes.len() as u64 + overhead;
        *lowest = Some(lowest.map_or(n, |v| v.min(n)));
        if n <= max {
            best = Some(Candidate { bytes, quality });
            if i == 0 || n >= max - max * 3 / 100 {
                break;
            }
            lo = q + 1;
        } else {
            if i == 1 {
                break;
            }
            hi = q - 1;
        }
        if !lossy || lo > hi {
            break;
        }
    }
    Ok(best)
}
/// Searches raw encodings and adds the metadata only to the chosen one.
fn target_candidate(
    max: u64,
    lossy: bool,
    raw: &dyn Fn(Option<u8>) -> Result<Vec<u8>, ApiError>,
    embed: &dyn Fn(Vec<u8>) -> Result<Vec<u8>, ApiError>,
    embeds: bool,
    lowest: &mut Option<u64>,
) -> Result<Option<Candidate>, ApiError> {
    if !embeds {
        return search(max, 0, lossy, raw, lowest);
    }
    // The first trial is also the first one `search` asks for; reuse it.
    let quality = lossy.then_some(95);
    let first = raw(quality)?;
    let length = first.len() as u64;
    let embedded = embed(first.clone())?;
    let overhead = (embedded.len() as u64).saturating_sub(length);
    let mut first = Some(first);
    let found = search(
        max,
        overhead,
        lossy,
        |q| match first.take() {
            Some(bytes) => Ok(bytes),
            None => raw(q),
        },
        lowest,
    )?;
    let Some(Candidate { bytes, quality }) = found else {
        return Ok(None);
    };
    let bytes = embed(bytes)?;
    if bytes.len() as u64 <= max {
        return Ok(Some(Candidate { bytes, quality }));
    }
    // A container added more than it did for the first candidate. The limit
    // is a promise, so measure every complete file instead.
    search(max, 0, lossy, |q| embed(raw(q)?), lowest)
}
pub fn convert(path: &Path, rules: &Rules) -> Result<Converted, ApiError> {
    convert_cancelable(path, rules, &|| false)
}
pub fn convert_cancelable(
    path: &Path,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
) -> Result<Converted, ApiError> {
    isolated(|| convert_inner(path, rules, cancel))
}
fn convert_inner(
    path: &Path,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
) -> Result<Converted, ApiError> {
    if cancel() {
        return Err(canceled());
    }
    let source = Source::read(path, &rules.metadata)?;
    if cancel() {
        return Err(canceled());
    }
    render(&source, rules, cancel, false)
}

pub(crate) fn shrink_sizes(dim: Size, rules: &Rules, format: &str) -> impl Iterator<Item = Size> {
    let enabled = matches!(
        rules.compression,
        Compression::Target {
            allow_shrink: true,
            ..
        }
    ) && format != "png"
        && matches!(
            rules.resize,
            Resize::Fit { .. }
                | Resize::LongEdge { .. }
                | Resize::Width { .. }
                | Resize::Height { .. }
                | Resize::Percent { .. }
        );
    std::iter::successors(Some(dim), move |&(w, h)| {
        let next = (
            (f64::from(w) * 0.85).round().max(1.) as u32,
            (f64::from(h) * 0.85).round().max(1.) as u32,
        );
        (enabled && next != (w, h)).then_some(next)
    })
    .skip(1)
    .take(2)
}

fn render(
    source: &Source,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
    estimating: bool,
) -> Result<Converted, ApiError> {
    let orig = source.oriented_size();
    let format = if rules.format == "source" {
        fmt_name(source.format)
    } else {
        rules.format.as_str()
    };
    let mut estimate = Estimate {
        id: String::new(),
        width: orig.0,
        height: orig.1,
        output_format: format.into(),
        estimated_bytes: None,
        predicted: "write".into(),
        quality_used: None,
        note: None,
    };
    let full_size = match dimensions(orig.0, orig.1, &rules.resize, rules.prevent_upscale) {
        Err(e) if e.code == "holdCrop" => {
            estimate.predicted = "holdCrop".into();
            estimate.note = Some(e.message);
            return Ok(Converted {
                bytes: vec![],
                estimate,
                min_tried_bytes: None,
            });
        }
        other => other?,
    };
    estimate.width = full_size.0;
    estimate.height = full_size.1;
    if !matches!(format, "jpeg" | "png" | "webp")
        || matches!(rules.compression, Compression::Lossless) && format == "jpeg"
    {
        estimate.predicted = "needFormat".into();
        return Ok(Converted {
            bytes: vec![],
            estimate,
            min_tried_bytes: None,
        });
    }
    // Small guarded canvases can be checked exactly within the sample's pixel budget.
    let sample = estimating
        && full_size.0.max(full_size.1) > 768
        && (!rules.guard_growth || u64::from(full_size.0) * u64::from(full_size.1) > 768 * 768)
        && !matches!(rules.compression, Compression::Target { .. })
        && !matches!(rules.resize, Resize::Crop { .. } | Resize::Pad { .. });
    let mut result_size = if sample {
        dimensions(
            full_size.0,
            full_size.1,
            &Resize::LongEdge { pixels: 768 },
            true,
        )?
    } else {
        full_size
    };
    let check_canceled = || if cancel() { Err(canceled()) } else { Ok(()) };
    let (decoded, profile_changed) = source.decode(
        result_size,
        matches!(rules.resize, Resize::Crop { .. }),
        sample,
    )?;
    check_canceled()?;
    let mut image = finish(decoded, orig, result_size, source.meta.orientation, rules)?;
    let mut lowest = None;
    let mut smaller = shrink_sizes(result_size, rules, format);
    let lossy = format != "png" && !matches!(rules.compression, Compression::Lossless);
    loop {
        check_canceled()?;
        let prepared = prepare(&image, format, lossy, rules.background_rgb);
        let embedding = source.meta.embedding(&rules.metadata, result_size)?;
        let embed = |bytes: Vec<u8>| match &embedding {
            Some(embedding) => embedding.apply(bytes),
            None => Ok(bytes),
        };
        let raw = |q: Option<u8>| {
            check_canceled()?;
            encode(&prepared, format, q)
        };
        let candidate = match &rules.compression {
            Compression::Target { max_bytes, .. } => {
                let max = *max_bytes;
                if max == 0 || max > 9_007_199_254_740_991 {
                    return Err(codec("목표 용량이 유효하지 않습니다."));
                }
                target_candidate(max, lossy, &raw, &embed, embedding.is_some(), &mut lowest)?
            }
            Compression::Quality {
                quality,
                quality_by_format,
            } => {
                let q = quality_by_format
                    .as_ref()
                    .and_then(|m| m.get(format))
                    .unwrap_or(quality);
                if !(1..=100).contains(q) {
                    return Err(codec("품질은 1~100이어야 합니다."));
                }
                let quality = (format != "png").then_some(*q);
                Some(Candidate {
                    bytes: embed(raw(quality)?)?,
                    quality,
                })
            }
            Compression::Lossless => Some(Candidate {
                bytes: embed(raw(None)?)?,
                quality: None,
            }),
        };
        let predicted_size = if sample { full_size } else { result_size };
        (estimate.width, estimate.height) = predicted_size;
        if let Some(Candidate { mut bytes, quality }) = candidate {
            let predicted_bytes = if sample {
                let payload = compressed_payload(&bytes)?;
                let overhead = bytes.len() as u64 - payload;
                let area = u64::from(full_size.0) * u64::from(full_size.1);
                let sampled = u64::from(result_size.0) * u64::from(result_size.1);
                estimate.note = Some("긴 변 768px 표본으로 계산한 예상 용량입니다.".into());
                overhead + (payload * area + sampled / 2) / sampled
            } else {
                bytes.len() as u64
            };
            estimate.estimated_bytes = Some(predicted_bytes);
            estimate.quality_used = quality;
            if rules.guard_growth && predicted_bytes >= source.bytes.len() as u64 {
                let can_copy = orig == predicted_size
                    && source.meta.orientation == Orientation::NoTransforms
                    && format == fmt_name(source.format)
                    && !profile_changed
                    && (rules.metadata == "keep" || metadata::is_clean(&source.bytes));
                if can_copy {
                    estimate.predicted = "keepOriginal".into();
                    estimate.estimated_bytes = Some(source.bytes.len() as u64);
                    if !estimating {
                        drop(bytes);
                        bytes = source.bytes.to_vec();
                    }
                } else {
                    estimate.predicted = "skipGrowth".into();
                }
            }
            return Ok(Converted {
                bytes,
                estimate,
                min_tried_bytes: lowest,
            });
        }
        let Some(next) = smaller.next() else {
            break;
        };
        check_canceled()?;
        drop(prepared);
        result_size = next;
        image = geometry::resample(image, next, &rules.filter, false)?;
    }
    estimate.predicted = "targetUnmet".into();
    estimate.note = Some("목표 바이트 이하인 후보가 없습니다.".into());
    Ok(Converted {
        bytes: vec![],
        estimate,
        min_tried_bytes: lowest,
    })
}

fn compressed_payload(encoded: &[u8]) -> Result<u64, ApiError> {
    use img_parts::DynImage;
    let parts = DynImage::from_bytes(Bytes::copy_from_slice(encoded))
        .map_err(codec)?
        .ok_or_else(|| codec("샘플 컨테이너를 읽을 수 없습니다."))?;
    let payload: usize = match parts {
        DynImage::Png(png) => png
            .chunks_by_type(*b"IDAT")
            .map(|c| c.contents().len())
            .sum(),
        DynImage::Jpeg(jpeg) => jpeg
            .segments()
            .iter()
            .map(|s| s.len_with_entropy() - s.len())
            .sum(),
        DynImage::WebP(webp) => webp
            .chunks()
            .iter()
            .filter(|c| matches!(&c.id(), b"VP8 " | b"VP8L" | b"ALPH"))
            .filter_map(|c| c.content().data())
            .map(|d| d.len())
            .sum(),
    };
    Ok(payload as u64)
}

pub fn estimate(
    path: &Path,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
) -> Result<Estimate, ApiError> {
    isolated(|| {
        if cancel() {
            return Err(canceled());
        }
        let source = Source::read(path, &rules.metadata)?;
        Ok(render(&source, rules, cancel, true)?.estimate)
    })
}

fn needs_reduction(input: Size) -> bool {
    u64::from(input.0) * u64::from(input.1) >= 24_000_000
}
/// The size a JPEG is decoded at when a full raster is unnecessary. The memory
/// model uses the same function, so both always agree on the raster.
pub(crate) fn reduced_jpeg_size(
    input: Size,
    desired: Size,
    crop: bool,
    preview: bool,
) -> Option<Size> {
    let margin = if needs_reduction(input) {
        1
    } else if preview && u64::from(input.0) * u64::from(input.1) >= 2_000_000 {
        2
    } else {
        return None;
    };
    let desired = (
        desired.0.saturating_mul(margin),
        desired.1.saturating_mul(margin),
    );
    [8, 4, 2]
        .into_iter()
        .find(|d| {
            let width_fits = input.0 / d >= desired.0;
            let height_fits = input.1 / d >= desired.1;
            if crop {
                width_fits && height_fits
            } else {
                width_fits || height_fits
            }
        })
        .map(|d| (input.0.div_ceil(d), input.1.div_ceil(d)))
}
pub fn thumbnail(path: &Path, max_edge: u32) -> Result<Vec<u8>, ApiError> {
    isolated(|| render_thumbnail(Source::read(path, "strip")?, max_edge))
}
pub fn thumbnail_bytes(bytes: Vec<u8>, max_edge: u32) -> Result<Vec<u8>, ApiError> {
    isolated(|| render_thumbnail(Source::from_bytes(bytes.into(), "strip")?, max_edge))
}
fn render_thumbnail(source: Source, max_edge: u32) -> Result<Vec<u8>, ApiError> {
    let orig = source.oriented_size();
    let resize = Resize::LongEdge {
        pixels: max_edge.clamp(1, 4096),
    };
    let size = dimensions(orig.0, orig.1, &resize, true)?;
    let (image, _) = source.decode(size, false, true)?;
    let mut image = geometry::resample(
        image,
        orient_size(size, source.meta.orientation),
        "bilinear",
        false,
    )?;
    image.apply_orientation(source.meta.orientation);
    // Previews are transient and local: favor encoding speed over size.
    let mut out = vec![];
    image
        .write_with_encoder(PngEncoder::new_with_quality(
            &mut out,
            CompressionType::Fast,
            FilterType::Sub,
        ))
        .map_err(codec)?;
    Ok(out)
}

#[cfg(test)]
mod isolation_tests {
    use super::*;
    #[test]
    fn a_codec_panic_leaves_the_next_image_processable() {
        let attempts: Vec<_> = (0..3)
            .map(|index| {
                isolated(|| {
                    assert_ne!(index, 1, "synthetic codec panic");
                    Ok(index)
                })
            })
            .collect();
        assert_eq!(attempts[1].as_ref().unwrap_err().code, "decodePanic");
        assert!(attempts[0].is_ok() && attempts[2].is_ok());
    }
}

#[cfg(test)]
mod search_tests {
    use super::*;
    use std::cell::Cell;

    fn photo(alpha: bool) -> DynamicImage {
        let image = image::RgbaImage::from_fn(96, 64, |x, y| {
            let a = if alpha { (x * 2) as u8 } else { 255 };
            image::Rgba([(x * 3) as u8, (y * 5) as u8, (x * y) as u8, a])
        });
        if alpha {
            DynamicImage::ImageRgba8(image)
        } else {
            DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(image).into_rgb8())
        }
    }

    #[test]
    fn opaque_rasters_are_borrowed_and_converted_rasters_match_the_encoder() {
        let opaque = photo(false);
        for (format, lossy) in [
            ("jpeg", true),
            ("webp", true),
            ("webp", false),
            ("png", false),
        ] {
            let prepared = prepare(&opaque, format, lossy, [255; 3]);
            assert!(matches!(prepared, Prepared::Borrowed(_)), "{format}");
        }
        for source in [
            photo(true),
            DynamicImage::ImageLuma8(opaque.to_luma8()),
            DynamicImage::ImageLumaA16(photo(true).to_luma_alpha16()),
            DynamicImage::ImageRgb16(opaque.to_rgb16()),
            DynamicImage::ImageRgba16(photo(true).to_rgba16()),
        ] {
            for (format, quality) in [("jpeg", Some(80)), ("webp", Some(80)), ("png", None)] {
                let prepared = prepare(&source, format, quality.is_some(), [9, 8, 7]);
                let bytes = encode(&prepared, format, quality).unwrap();
                let out = image::load_from_memory(&bytes).unwrap();
                assert_eq!((out.width(), out.height()), (96, 64));
                let keeps_alpha = format != "jpeg" && source.color().has_alpha();
                assert_eq!(
                    out.color().has_alpha(),
                    keeps_alpha,
                    "{format} {:?}",
                    source.color()
                );
            }
        }
    }

    #[cfg(feature = "lossy-webp")]
    #[test]
    fn opaque_webp_from_rgb_is_identical_to_the_rgba_import() {
        let opaque = photo(false);
        let rgba = DynamicImage::ImageRgba8(opaque.to_rgba8());
        assert_eq!(
            encode(&opaque, "webp", Some(82)).unwrap(),
            encode(&rgba, "webp", Some(82)).unwrap()
        );
    }

    #[test]
    fn transparent_pixels_are_blended_onto_the_background_once() {
        let mut image = image::RgbaImage::new(3, 1);
        image.put_pixel(0, 0, image::Rgba([1, 2, 3, 255]));
        image.put_pixel(1, 0, image::Rgba([1, 2, 3, 0]));
        image.put_pixel(2, 0, image::Rgba([255, 255, 255, 128]));
        let rgb = composite(&DynamicImage::ImageRgba8(image), [0, 100, 200]);
        assert_eq!(rgb.get_pixel(0, 0).0, [1, 2, 3]);
        assert_eq!(rgb.get_pixel(1, 0).0, [0, 100, 200]);
        assert_eq!(rgb.get_pixel(2, 0)[0], 188); // Half of white in linear light.
    }

    /// Each quality step is one byte, so the boundary is easy to place.
    fn fake(q: Option<u8>) -> Result<Vec<u8>, ApiError> {
        Ok(vec![0; 1000 + usize::from(q.unwrap_or(0))])
    }

    #[test]
    fn metadata_is_counted_in_the_search_but_added_only_to_the_result() {
        let embeds = Cell::new(0);
        let encodes = Cell::new(0);
        let embed = |mut bytes: Vec<u8>| {
            embeds.set(embeds.get() + 1);
            bytes.extend([1; 50]);
            Ok(bytes)
        };
        let raw = |q| {
            encodes.set(encodes.get() + 1);
            fake(q)
        };
        let mut lowest = None;
        let found = target_candidate(1100, true, &raw, &embed, true, &mut lowest)
            .unwrap()
            .unwrap();
        assert!(found.bytes.len() <= 1100);
        assert!(found.bytes.ends_with(&[1; 50]));
        assert_eq!(
            found.bytes.len(),
            1050 + usize::from(found.quality.unwrap())
        );
        assert_eq!(embeds.get(), 2, "one measurement and one result");
        assert!(encodes.get() <= 7, "the measured encoding is reused");
        assert_eq!(lowest, Some(1090));
    }

    #[test]
    fn a_larger_final_container_never_exceeds_the_target() {
        let calls = Cell::new(0);
        // Every container after the first grows by an unexpected amount.
        let embed = |mut bytes: Vec<u8>| {
            calls.set(calls.get() + 1);
            bytes.extend(vec![1; if calls.get() == 1 { 10 } else { 40 }]);
            Ok(bytes)
        };
        let mut lowest = None;
        let found = target_candidate(1085, true, &fake, &embed, true, &mut lowest).unwrap();
        assert!(found.is_some_and(|c| c.bytes.len() <= 1085));
        let mut lowest = None;
        let none = target_candidate(900, true, &fake, &embed, true, &mut lowest).unwrap();
        assert!(none.is_none());
        assert!(lowest.is_some_and(|n| n > 900));
    }

    #[test]
    fn previews_reduce_smaller_jpegs_but_keep_twice_the_requested_resolution() {
        let camera = (4000, 3000); // 12 MP
        assert_eq!(reduced_jpeg_size(camera, (160, 120), false, false), None);
        assert_eq!(
            reduced_jpeg_size(camera, (160, 120), false, true),
            Some((500, 375))
        );
        assert_eq!(
            reduced_jpeg_size(camera, (768, 576), false, true),
            Some((2000, 1500))
        );
        assert_eq!(reduced_jpeg_size(camera, (1536, 1152), false, true), None);
        assert_eq!(
            reduced_jpeg_size((1600, 1200), (160, 120), false, true),
            None
        );
        for preview in [false, true] {
            assert_eq!(
                reduced_jpeg_size((6000, 4000), (1500, 1000), false, preview),
                Some((1500, 1000))
            );
        }
    }

    #[test]
    fn a_truncated_photo_still_gets_a_thumbnail() {
        let image = DynamicImage::ImageRgb8(image::RgbImage::from_fn(2000, 1200, |x, y| {
            image::Rgb([(x / 8) as u8, (y / 5) as u8, 90])
        }));
        let mut bytes = encode(&image, "jpeg", Some(85)).unwrap();
        let whole = thumbnail_bytes(bytes.clone(), 160).unwrap();
        let whole = image::load_from_memory(&whole).unwrap();
        assert_eq!((whole.width(), whole.height()), (160, 96));
        let expected = image.resize_exact(160, 96, image::imageops::FilterType::Triangle);
        let difference: u64 = whole
            .to_rgb8()
            .as_raw()
            .iter()
            .zip(expected.to_rgb8().as_raw())
            .map(|(a, b)| u64::from(a.abs_diff(*b)))
            .sum();
        assert!(difference / (160 * 96 * 3) <= 2, "{difference}");
        bytes.truncate(bytes.len() * 3 / 4);
        let full = image::load_from_memory(&bytes).is_ok();
        assert_eq!(thumbnail_bytes(bytes, 160).is_ok(), full);
    }
}
