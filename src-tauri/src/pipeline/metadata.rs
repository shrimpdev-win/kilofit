use std::io::Cursor;

use exif::{In, Tag, Value};
use image::metadata::Orientation;
use img_parts::{
    Bytes, DynImage, ImageEXIF,
    jpeg::JpegSegment,
    png::PngChunk,
    riff::{RiffChunk, RiffContent},
};

use crate::model::ApiError;

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("metadataUnsupported", msg)
}

pub struct SourceMetadata {
    exif: Option<exif::Exif>,
    extra: Vec<Extra>,
    pub orientation: Orientation,
}
/// The metadata for one output size, serialized once and added to any number
/// of encoded candidates.
pub struct Embedding<'a> {
    source: &'a SourceMetadata,
    exif: Option<Bytes>,
    dims: (u32, u32),
}
enum Extra {
    Jpeg(JpegSegment),
    Png(PngChunk),
    Webp(RiffChunk),
}

// Inspect every scan, including inter-scan APP segments and bytes past EOI.
fn clean_jpeg(bytes: &[u8]) -> bool {
    if !bytes.starts_with(&[0xff, 0xd8]) {
        return false;
    }
    let mut i = 2usize;
    while i < bytes.len() {
        let Some(next) = bytes[i..].iter().position(|b| *b == 0xff) else {
            return false;
        };
        i += next + 1;
        while bytes.get(i) == Some(&0xff) {
            i += 1;
        }
        let Some(&marker) = bytes.get(i) else {
            return false;
        };
        i += 1;
        match marker {
            0x00 | 0xd0..=0xd7 => continue,
            0xd9 => return i == bytes.len(),
            0xc0..=0xc4 | 0xda..=0xdd | 0xe0 | 0xee => (),
            _ => return false,
        }
        let Some(length) = bytes.get(i..i + 2) else {
            return false;
        };
        let len = u16::from_be_bytes([length[0], length[1]]) as usize;
        if len < 2 || len > bytes.len() - i {
            return false;
        }
        let payload = &bytes[i + 2..i + len];
        if marker == 0xe0
            && !(payload.len() == 14 && payload.starts_with(b"JFIF\0") && payload[12..] == [0, 0])
        {
            return false;
        }
        if marker == 0xee && !(payload.len() == 12 && payload.starts_with(b"Adobe")) {
            return false;
        }
        i += len;
    }
    false
}

/// Whether a file holds only image data, so an unchanged copy satisfies a
/// metadata removal policy. This scans the whole file; call it only when an
/// original may be copied.
pub fn is_clean(bytes: &Bytes) -> bool {
    match DynImage::from_bytes(bytes.clone()) {
        Ok(Some(DynImage::Jpeg(_))) => clean_jpeg(bytes),
        Ok(Some(DynImage::Png(p))) => {
            p.len() == bytes.len()
                && p.chunks().iter().all(|c| {
                    matches!(
                        &c.kind(),
                        b"IHDR"
                            | b"PLTE"
                            | b"IDAT"
                            | b"IEND"
                            | b"tRNS"
                            | b"sRGB"
                            | b"gAMA"
                            | b"cHRM"
                    )
                })
        }
        Ok(Some(DynImage::WebP(w))) => {
            w.len() as usize == bytes.len()
                && w.chunks()
                    .iter()
                    .all(|c| matches!(&c.id(), b"VP8 " | b"VP8L" | b"VP8X" | b"ALPH"))
        }
        _ => false,
    }
}

impl SourceMetadata {
    pub fn parse(bytes: &Bytes, policy: &str) -> Result<Self, ApiError> {
        let parts = DynImage::from_bytes(bytes.clone())
            .map_err(|e| invalid(e.to_string()))?
            .ok_or_else(|| invalid("지원하지 않는 이미지 형식입니다."))?;
        let raw = match &parts {
            DynImage::WebP(w) => w
                .chunk_by_id(*b"EXIF")
                .and_then(|c| c.content().data())
                .cloned(),
            _ => parts.exif(),
        };
        let raw = raw
            .as_deref()
            .map(|b| b.strip_prefix(b"Exif\0\0").unwrap_or(b));
        if raw.is_some_and(|b| b.len() > 8 << 20) {
            return Err(invalid("EXIF 블록이 너무 큽니다."));
        }
        let exif = raw
            .filter(|_| policy != "strip")
            .map(|b| exif::Reader::new().read_raw(b.to_vec()))
            .transpose()
            .map_err(|e| invalid(e.to_string()))?;
        let orientation = exif
            .as_ref()
            .and_then(|e| e.get_field(Tag::Orientation, In::PRIMARY))
            .and_then(|f| f.value.get_uint(0))
            .and_then(|v| u8::try_from(v).ok())
            .and_then(Orientation::from_exif)
            .or_else(|| raw.and_then(Orientation::from_exif_chunk))
            .unwrap_or(Orientation::NoTransforms);
        let mut extra = vec![];
        let keep = policy == "keep";
        match parts {
            DynImage::Jpeg(j) => {
                if keep {
                    for seg in j.segments() {
                        let m = seg.marker();
                        if m == 0xfe
                            || (0xe1..=0xef).contains(&m)
                                && m != 0xee
                                && !seg.contents().starts_with(b"Exif\0\0")
                                && !seg.contents().starts_with(b"ICC_PROFILE\0")
                        {
                            extra.push(Extra::Jpeg(seg.clone()));
                        }
                    }
                }
            }
            DynImage::Png(p) => {
                if p.chunk_by_type(*b"acTL").is_some() {
                    return Err(ApiError::new(
                        "animated",
                        "움직이는 PNG는 지원하지 않습니다.",
                    ));
                }
                if keep {
                    for c in p.chunks() {
                        if matches!(&c.kind(), b"tEXt" | b"iTXt" | b"zTXt" | b"tIME" | b"pHYs") {
                            extra.push(Extra::Png(c.clone()));
                        }
                    }
                }
            }
            DynImage::WebP(w) => {
                if w.has_chunk(*b"ANIM") || w.has_chunk(*b"ANMF") {
                    return Err(ApiError::new(
                        "animated",
                        "움직이는 WebP는 지원하지 않습니다.",
                    ));
                }
                if keep && let Some(c) = w.chunk_by_id(*b"XMP ") {
                    extra.push(Extra::Webp(c.clone()));
                }
            }
        }
        Ok(Self {
            exif,
            extra,
            orientation,
        })
    }
    fn exif_bytes(&self, policy: &str, w: u32, h: u32) -> Result<Option<Bytes>, ApiError> {
        let Some(source) = &self.exif else {
            return Ok(None);
        };
        let mut writer = exif::experimental::Writer::new();
        let mut fields = Vec::new();
        for field in source.fields().filter(|f| f.ifd_num == In::PRIMARY) {
            if policy == "copyright" && !matches!(field.tag, Tag::Artist | Tag::Copyright) {
                continue;
            }
            let mut field = field.clone();
            match field.tag {
                Tag::Orientation | Tag::ColorSpace => field.value = Value::Short(vec![1]),
                Tag::ImageWidth | Tag::PixelXDimension => field.value = Value::Long(vec![w]),
                Tag::ImageLength | Tag::PixelYDimension => field.value = Value::Long(vec![h]),
                Tag::JPEGInterchangeFormat
                | Tag::JPEGInterchangeFormatLength
                | Tag::StripOffsets
                | Tag::StripByteCounts => continue,
                _ => (),
            }
            fields.push(field);
        }
        for field in &fields {
            writer.push_field(field);
        }
        if fields.is_empty() {
            return Ok(None);
        }
        let mut out = Cursor::new(Vec::new());
        writer
            .write(&mut out, source.little_endian())
            .map_err(|e| invalid(e.to_string()))?;
        Ok(Some(out.into_inner().into()))
    }
    /// Returns `None` when the policy adds nothing to the encoded image.
    pub fn embedding(
        &self,
        policy: &str,
        dims: (u32, u32),
    ) -> Result<Option<Embedding<'_>>, ApiError> {
        if policy == "strip" {
            return Ok(None);
        }
        if !matches!(policy, "keep" | "copyright") {
            return Err(invalid("알 수 없는 정보 보존 정책입니다."));
        }
        let exif = self.exif_bytes(policy, dims.0, dims.1)?;
        Ok(
            (exif.is_some() || !self.extra.is_empty()).then_some(Embedding {
                source: self,
                exif,
                dims,
            }),
        )
    }
}
impl Embedding<'_> {
    pub fn apply(&self, encoded: Vec<u8>) -> Result<Vec<u8>, ApiError> {
        let dims = self.dims;
        let mut dst = DynImage::from_bytes(encoded.into())
            .map_err(|e| invalid(e.to_string()))?
            .ok_or_else(|| invalid("출력 컨테이너를 해석할 수 없습니다."))?;
        if let Some(data) = self.exif.clone() {
            match &mut dst {
                DynImage::Jpeg(_) if data.len() > 65527 => {
                    return Err(invalid("EXIF가 JPEG 세그먼트 한도를 초과합니다."));
                }
                DynImage::WebP(w) => w
                    .chunks_mut()
                    .push(RiffChunk::new(*b"EXIF", RiffContent::Data(data))),
                _ => dst.set_exif(Some(data)),
            }
        }
        for extra in &self.source.extra {
            match (&mut dst, extra) {
                (DynImage::Jpeg(j), Extra::Jpeg(seg)) => j.segments_mut().insert(1, seg.clone()),
                (DynImage::Png(p), Extra::Png(c)) => {
                    let pos = if c.kind() == *b"pHYs" {
                        p.remove_chunks_by_type(*b"pHYs");
                        1 // Physical dimensions precede the first IDAT.
                    } else {
                        p.chunks().len() - 1
                    };
                    p.chunks_mut().insert(pos, c.clone());
                }
                (_, Extra::Png(c)) if c.kind() == *b"pHYs" => (),
                (DynImage::WebP(w), Extra::Webp(c)) => w.chunks_mut().push(c.clone()),
                _ => {
                    return Err(invalid(
                        "원본 부가 정보를 대상 형식에서 보존할 수 없습니다. 정보 제거 정책을 선택하세요.",
                    ));
                }
            }
        }
        if let DynImage::WebP(w) = &mut dst {
            // Rebuild the extended header: img-parts 0.3 does not update existing VP8X flags.
            let mut header = vec![0u8; 10];
            let has_alpha = w.has_chunk(*b"ALPH")
                || w.chunk_by_id(*b"VP8L")
                    .and_then(|chunk| chunk.content().data())
                    .and_then(|data| data.get(4))
                    .is_some_and(|flags| flags & 0x10 != 0);
            header[0] = (u8::from(has_alpha) << 4)
                | (u8::from(w.has_chunk(*b"EXIF")) << 3)
                | (u8::from(w.has_chunk(*b"XMP ")) << 2);
            header[4..7].copy_from_slice(&(dims.0 - 1).to_le_bytes()[..3]);
            header[7..10].copy_from_slice(&(dims.1 - 1).to_le_bytes()[..3]);
            w.remove_chunks_by_id(*b"VP8X");
            w.chunks_mut().insert(
                0,
                RiffChunk::new(*b"VP8X", RiffContent::Data(header.into())),
            );
        }
        Ok(dst.encoder().bytes().to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};

    fn encoded(format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(8, 6)
            .write_to(&mut out, format)
            .unwrap();
        out.into_inner()
    }
    fn artist() -> Bytes {
        let field = exif::Field {
            tag: Tag::Artist,
            ifd_num: In::PRIMARY,
            value: Value::Ascii(vec![b"shrimpdev".to_vec()]),
        };
        let mut writer = exif::experimental::Writer::new();
        writer.push_field(&field);
        let mut out = Cursor::new(Vec::new());
        writer.write(&mut out, false).unwrap();
        out.into_inner().into()
    }

    #[test]
    fn only_files_without_metadata_or_trailing_bytes_are_clean() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let plain = encoded(format);
            assert!(is_clean(&plain.clone().into()), "{format:?}");
            let mut trailing = plain.clone();
            trailing.extend(b"hidden location");
            assert!(!is_clean(&trailing.into()), "{format:?}");
            let mut tagged = DynImage::from_bytes(plain.into()).unwrap().unwrap();
            tagged.set_exif(Some(artist()));
            assert!(!is_clean(&tagged.encoder().bytes()), "{format:?}");
        }
        assert!(!is_clean(&Bytes::from_static(b"not an image")));
    }

    #[test]
    fn one_embedding_adds_the_same_size_to_every_candidate() {
        for format in [ImageFormat::Jpeg, ImageFormat::Png, ImageFormat::WebP] {
            let mut source = DynImage::from_bytes(encoded(format).into())
                .unwrap()
                .unwrap();
            source.set_exif(Some(artist()));
            let meta = SourceMetadata::parse(&source.encoder().bytes(), "keep").unwrap();
            assert!(meta.embedding("strip", (8, 6)).unwrap().is_none());
            assert!(meta.embedding("unknown", (8, 6)).is_err());
            let embedding = meta.embedding("copyright", (8, 6)).unwrap().unwrap();
            let overhead = |image: DynamicImage| {
                let mut raw = Cursor::new(Vec::new());
                image.write_to(&mut raw, format).unwrap();
                let raw = raw.into_inner();
                let length = raw.len();
                let out = embedding.apply(raw).unwrap();
                let read = SourceMetadata::parse(&out.clone().into(), "keep").unwrap();
                assert!(
                    read.exif
                        .unwrap()
                        .get_field(Tag::Artist, In::PRIMARY)
                        .is_some()
                );
                out.len() - length
            };
            let busy = DynamicImage::ImageRgb8(image::RgbImage::from_fn(8, 6, |x, y| {
                image::Rgb([(x * 31) as u8, (y * 41) as u8, (x * y * 7) as u8])
            }));
            assert_eq!(
                overhead(DynamicImage::new_rgb8(8, 6)),
                overhead(busy),
                "{format:?}"
            );
        }
    }
}
