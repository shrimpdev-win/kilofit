use crate::model::ApiError;
use image::{ImageDecoder, ImageFormat};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read},
};

pub(super) struct Header {
    pub format: &'static str,
    pub width: u32,
    pub height: u32,
    pub alpha: bool,
    pub exif: bool,
    pub jpeg_channels: u8,
    pub jpeg_coefficient_bytes: u64,
    pub jpeg_progressive: bool,
}
fn damaged() -> ApiError {
    ApiError::new("invalidImage", "이미지 헤더를 읽을 수 없습니다.")
}
fn read_error(e: std::io::Error) -> ApiError {
    match e.kind() {
        std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::InvalidData => damaged(),
        std::io::ErrorKind::PermissionDenied => {
            ApiError::new("accessDenied", "파일을 읽을 권한이 없습니다.")
        }
        _ => ApiError::new(
            "cloudUnavailable",
            format!("파일 데이터를 가져올 수 없습니다. {e}"),
        ),
    }
}
fn image_error(e: image::ImageError) -> ApiError {
    if let image::ImageError::IoError(e) = e {
        read_error(e)
    } else {
        damaged()
    }
}
fn orient(width: u32, height: u32, exif: Option<&[u8]>) -> (u32, u32) {
    let o = exif.and_then(image::metadata::Orientation::from_exif_chunk);
    use image::metadata::Orientation::*;
    if matches!(
        o,
        Some(Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH)
    ) {
        (height, width)
    } else {
        (width, height)
    }
}

fn jpeg(mut r: BufReader<File>) -> Result<Header, ApiError> {
    let mut magic = [0; 2];
    r.read_exact(&mut magic).map_err(|_| damaged())?;
    let mut dims = None;
    let mut exif = None;
    for _ in 0..4096 {
        let mut byte = [0; 1];
        r.read_exact(&mut byte).map_err(|_| damaged())?;
        if byte[0] != 0xff {
            return Err(damaged());
        }
        for _ in 0..4096 {
            r.read_exact(&mut byte).map_err(|_| damaged())?;
            if byte[0] != 0xff {
                break;
            }
        }
        if byte[0] == 0xff {
            return Err(damaged());
        }
        let marker = byte[0];
        if matches!(marker, 0xda | 0xd9) {
            break;
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        let mut len = [0; 2];
        r.read_exact(&mut len).map_err(|_| damaged())?;
        let size = u16::from_be_bytes(len).checked_sub(2).ok_or_else(damaged)? as usize;
        if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) {
            let mut data = [0; 6];
            if size < data.len() || dims.is_some() {
                return Err(damaged());
            }
            r.read_exact(&mut data).map_err(|_| damaged())?;
            let w = u16::from_be_bytes([data[3], data[4]]) as u32;
            let h = u16::from_be_bytes([data[1], data[2]]) as u32;
            let channels = data[5];
            if !(1..=4).contains(&channels) || size < 6 + usize::from(channels) * 3 {
                return Err(damaged());
            }
            let mut max_x = 1;
            let mut max_y = 1;
            let mut blocks = 0;
            for _ in 0..channels {
                let mut component = [0; 3];
                r.read_exact(&mut component).map_err(|_| damaged())?;
                let x = u32::from(component[1] >> 4);
                let y = u32::from(component[1] & 15);
                if !(1..=4).contains(&x) || !(1..=4).contains(&y) {
                    return Err(damaged());
                }
                max_x = max_x.max(x);
                max_y = max_y.max(y);
                blocks += x * y;
            }
            let mcus = u64::from(w.div_ceil(8 * max_x)) * u64::from(h.div_ceil(8 * max_y));
            let coefficients = mcus * u64::from(blocks) * 64 * 2;
            dims = Some((
                w,
                h,
                channels,
                matches!(marker, 0xc2 | 0xc6 | 0xca | 0xce),
                coefficients,
            ));
            r.seek_relative((size - data.len() - usize::from(channels) * 3) as i64)
                .map_err(|_| damaged())?;
        } else if marker == 0xe1 && exif.is_none() {
            let mut data = vec![0; size];
            r.read_exact(&mut data).map_err(|_| damaged())?;
            if data.starts_with(b"Exif\0\0") {
                exif = Some(data.split_off(6));
            }
        } else {
            r.seek_relative(size as i64).map_err(|_| damaged())?;
        }
    }
    let (w, h, jpeg_channels, jpeg_progressive, jpeg_coefficient_bytes) =
        dims.ok_or_else(damaged)?;
    let (width, height) = orient(w, h, exif.as_deref());
    Ok(Header {
        format: "jpeg",
        width,
        height,
        exif: exif.is_some(),
        alpha: false,
        jpeg_channels,
        jpeg_coefficient_bytes,
        jpeg_progressive,
    })
}

fn header_for(format: &'static str, mut d: impl ImageDecoder) -> Result<Header, ApiError> {
    let (w, h) = d.dimensions();
    let exif = d.exif_metadata().map_err(|_| damaged())?;
    let (width, height) = orient(w, h, exif.as_deref());
    Ok(Header {
        format,
        width,
        height,
        alpha: d.color_type().has_alpha(),
        jpeg_channels: 0,
        jpeg_coefficient_bytes: 0,
        jpeg_progressive: false,
        exif: exif.is_some(),
    })
}

fn check_webp_chunks(r: &mut BufReader<File>) -> Result<(), ApiError> {
    let len = r.get_ref().metadata().map_err(read_error)?.len();
    let mut prefix = [0; 12];
    r.read_exact(&mut prefix).map_err(read_error)?;
    let end = 8 + u64::from(u32::from_le_bytes(
        prefix[4..8].try_into().expect("four bytes"),
    ));
    if end < 12 || end > len {
        return Err(damaged());
    }
    let mut pos = 12;
    let mut count = 0;
    while pos < end {
        count += 1;
        if count > 16_384 || end - pos < 8 {
            return Err(damaged());
        }
        let mut hdr = [0; 8];
        r.read_exact(&mut hdr).map_err(read_error)?;
        let size = u64::from(u32::from_le_bytes(
            hdr[4..8].try_into().expect("four bytes"),
        ));
        if matches!(&hdr[..4], b"EXIF" | b"ICCP" | b"XMP ") && size > 4 * 1024 * 1024 {
            return Err(ApiError::new(
                "metadataLimit",
                "이미지 메타데이터가 허용 크기를 초과했습니다.",
            ));
        }
        pos += 8 + size + (size % 2);
        if pos > end {
            return Err(damaged());
        }
        // Relative seeks keep chunk headers that are already buffered.
        r.seek_relative((size + size % 2) as i64)
            .map_err(read_error)?;
    }
    r.seek_relative(-(pos as i64)).map_err(read_error)
}

pub(super) fn read(file: File) -> Result<Header, ApiError> {
    let mut reader = BufReader::new(file);
    let data = reader.fill_buf().map_err(read_error)?;
    let format = image::guess_format(data).ok();
    // `fill_buf` consumed nothing. Seeking here would only discard the bytes
    // just read and double the reads of a scan.
    let h = match format {
        Some(ImageFormat::Jpeg) => jpeg(reader)?,
        Some(ImageFormat::Png) => {
            let mut limits = image::Limits::default();
            limits.max_alloc = Some(16 * 1024 * 1024);
            let d =
                image::codecs::png::PngDecoder::with_limits(reader, limits).map_err(image_error)?;
            if d.is_apng().map_err(|_| damaged())? {
                return Err(ApiError::new(
                    "animated",
                    "움직이는 이미지는 지원하지 않습니다.",
                ));
            }
            header_for("png", d)?
        }
        Some(ImageFormat::WebP) => {
            check_webp_chunks(&mut reader)?;
            let d = image::codecs::webp::WebPDecoder::new(reader).map_err(image_error)?;
            if d.has_animation() {
                return Err(ApiError::new(
                    "animated",
                    "움직이는 이미지는 지원하지 않습니다.",
                ));
            }
            header_for("webp", d)?
        }
        _ => {
            return Err(ApiError::new(
                "unsupportedFormat",
                "지원하지 않는 이미지 형식입니다.",
            ));
        }
    };
    if h.width == 0 || h.height == 0 {
        return Err(damaged());
    }
    Ok(h)
}
