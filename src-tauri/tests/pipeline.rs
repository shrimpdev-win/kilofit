use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use image_batch_lib::{
    model::{Compression, Resize, Rules},
    pipeline::{convert, dimensions, thumbnail},
};
use img_parts::{
    ImageEXIF,
    png::{Png, PngChunk},
};
use std::{fs, io::Cursor, path::Path};

fn rules() -> Rules {
    Rules {
        resize: Resize::Keep,
        prevent_upscale: true,
        filter: "lanczos3".into(),
        format: "png".into(),
        compression: Compression::Quality {
            quality: 85,
            quality_by_format: None,
        },
        metadata: "strip".into(),
        background_rgb: [255; 3],
        guard_growth: false,
    }
}

fn synthetic(w: u32, h: u32) -> Vec<u8> {
    let img = RgbaImage::from_fn(w, h, |x, y| {
        Rgba([((1 + x + y * w) % 255) as u8, 32, 64, 255])
    });
    let mut bytes = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(img)
        .write_to(&mut bytes, ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}
fn tagged(data: Vec<u8>, o: u16) -> Vec<u8> {
    let mut p = Png::from_bytes(data.into()).unwrap();
    let mut exif =
        Vec::from(*b"II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00");
    exif.extend(o.to_le_bytes());
    exif.extend([0; 6]);
    p.set_exif(Some(exif.into()));
    p.encoder().bytes().to_vec()
}
#[test]
fn every_exif_orientation_rotates_the_pixels_once_before_display() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("orientation.png");
    let expected = [
        [1, 2, 3, 4, 5, 6],
        [3, 2, 1, 6, 5, 4],
        [6, 5, 4, 3, 2, 1],
        [4, 5, 6, 1, 2, 3],
        [1, 4, 2, 5, 3, 6],
        [4, 1, 5, 2, 6, 3],
        [6, 3, 5, 2, 4, 1],
        [3, 6, 2, 5, 1, 4],
    ];
    for (i, pixels) in expected.into_iter().enumerate() {
        fs::write(&path, tagged(synthetic(3, 2), i as u16 + 1)).unwrap();
        let out = convert(&path, &rules()).unwrap();
        assert_eq!(out.estimate.predicted, "write");
        let image = image::load_from_memory(&out.bytes).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), if i < 4 { (3, 2) } else { (2, 3) });
        assert_eq!(image.pixels().map(|p| p[0]).collect::<Vec<_>>(), pixels);
        assert!(Png::from_bytes(out.bytes.into()).unwrap().exif().is_none());
        let thumb = image::load_from_memory(&thumbnail(&path, 160).unwrap())
            .unwrap()
            .into_rgba8();
        assert_eq!(thumb, image);
    }
}
#[test]
fn all_resize_modes_respect_dimensions_and_upscale_setting() {
    for (mode, size) in [
        (Resize::Width { pixels: 200 }, (100, 50)),
        (Resize::Height { pixels: 10 }, (20, 10)),
        (Resize::LongEdge { pixels: 60 }, (60, 30)),
        (
            Resize::Fit {
                width: 48,
                height: 40,
            },
            (48, 24),
        ),
        (Resize::Percent { value: 1.0 }, (1, 1)),
        (
            Resize::Crop {
                width: 35,
                height: 35,
            },
            (35, 35),
        ),
        (
            Resize::Pad {
                width: 150,
                height: 150,
            },
            (150, 150),
        ),
        (Resize::Keep, (100, 50)),
    ] {
        assert_eq!(dimensions(100, 50, &mode, true).unwrap(), size);
    }
    assert_eq!(
        dimensions(100, 50, &Resize::Width { pixels: 200 }, false).unwrap(),
        (200, 100)
    );
    assert_eq!(
        dimensions(
            100,
            50,
            &Resize::Crop {
                width: 200,
                height: 200
            },
            true
        )
        .unwrap_err()
        .code,
        "holdCrop"
    );
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("portrait.png");
    fs::write(&file, tagged(synthetic(60, 40), 6)).unwrap();
    let out = convert(
        &file,
        &Rules {
            resize: Resize::Width { pixels: 20 },
            ..rules()
        },
    )
    .unwrap();
    assert_eq!((out.estimate.width, out.estimate.height), (20, 30));
}
fn put_text(path: &Path, length: usize) {
    let mut png = Png::from_bytes(synthetic(8, 8).into()).unwrap();
    let mut text = b"Comment\0".to_vec();
    text.resize(length + 8, b'A');
    png.chunks_mut()
        .insert(1, PngChunk::new(*b"tEXt", text.into()));
    fs::write(path, png.encoder().bytes()).unwrap();
}
#[test]
fn final_container_including_metadata_must_fit_the_decimal_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("only-input.png");
    let rule = Rules {
        metadata: "keep".into(),
        compression: Compression::Target {
            max_bytes: 500_000,
            allow_shrink: false,
        },
        ..rules()
    };
    put_text(&path, 0);
    let overhead = convert(&path, &rule).unwrap().bytes.len();
    for total in [499_999usize, 500_000, 500_001] {
        put_text(&path, total - overhead);
        let out = convert(&path, &rule).unwrap();
        assert_eq!(out.min_tried_bytes, Some(total as u64));
        if total <= 500_000 {
            assert_eq!(out.bytes.len(), total);
            assert_eq!(out.estimate.predicted, "write");
        } else {
            assert!(out.bytes.is_empty());
            assert_eq!(out.estimate.predicted, "targetUnmet");
        }
    }
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
}
#[test]
fn alpha_composites_onto_selected_jpeg_background_and_survives_webp() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("alpha.png");
    RgbaImage::from_pixel(20, 20, Rgba([175u8, 20, 50, 0]))
        .save(&path)
        .unwrap();
    let rule = Rules {
        format: "jpeg".into(),
        background_rgb: [10, 80, 140],
        ..rules()
    };
    let jpeg = convert(&path, &rule).unwrap();
    let rgb = image::load_from_memory(&jpeg.bytes).unwrap().into_rgb8();
    for (&value, bg) in rgb.get_pixel(5, 5).0.iter().zip(rule.background_rgb) {
        assert!(value.abs_diff(bg) <= 3);
    }
    let webp = convert(
        &path,
        &Rules {
            format: "webp".into(),
            compression: Compression::Lossless,
            ..rule
        },
    )
    .unwrap();
    assert_eq!(
        image::load_from_memory(&webp.bytes)
            .unwrap()
            .into_rgba8()
            .get_pixel(5, 5)[3],
        0
    );
}
#[test]
fn guard_never_copies_private_metadata_and_bad_input_is_isolated() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.png");
    let b = tmp.path().join("b.png");
    let c = tmp.path().join("c.png");
    fs::write(&a, synthetic(18, 12)).unwrap();
    fs::write(&b, b"broken").unwrap();
    put_text(&c, 32);
    let results = [&a, &b, &c].map(|path| convert(path, &rules()).is_ok());
    assert_eq!(results, [true, false, true]);
    // Expanding the canvas changes the original bytes' eligibility for fallback.
    let rule = Rules {
        resize: Resize::Pad {
            width: 800,
            height: 800,
        },
        guard_growth: true,
        ..rules()
    };
    assert_eq!(convert(&c, &rule).unwrap().estimate.predicted, "skipGrowth");
    let mut guard = rules();
    guard.guard_growth = true;
    let mut original = Png::from_bytes(synthetic(2, 2).into()).unwrap();
    original.chunks_mut().insert(
        1,
        PngChunk::new(*b"tEXt", b"GPS\0X".as_slice().to_vec().into()),
    );
    let orig = original.encoder().bytes();
    fs::write(&c, &orig).unwrap();
    let out = convert(&c, &guard).unwrap();
    assert_ne!(out.estimate.predicted, "keepOriginal");
}

#[test]
fn copyright_policy_only_writes_allowed_fields_across_containers() {
    use exif::{Field, In, Tag, Value};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("capture.png");
    let fields = [
        Field {
            tag: Tag::Artist,
            ifd_num: In::PRIMARY,
            value: Value::Ascii(vec![b"Test Author".to_vec()]),
        },
        Field {
            tag: Tag::Make,
            ifd_num: In::PRIMARY,
            value: Value::Ascii(vec![b"Secret Camera".to_vec()]),
        },
    ];
    let mut writer = exif::experimental::Writer::new();
    for f in &fields {
        writer.push_field(f);
    }
    let mut tiff = Cursor::new(vec![]);
    writer.write(&mut tiff, true).unwrap();
    let mut input = Png::from_bytes(synthetic(24, 24).into()).unwrap();
    input.set_exif(Some(tiff.into_inner().into()));
    fs::write(&path, input.encoder().bytes()).unwrap();
    for format in ["jpeg", "png", "webp"] {
        for policy in ["copyright", "keep"] {
            let out = convert(
                &path,
                &Rules {
                    metadata: policy.into(),
                    format: format.into(),
                    ..rules()
                },
            )
            .unwrap();
            let exif = exif::Reader::new()
                .read_from_container(&mut Cursor::new(&out.bytes))
                .unwrap();
            assert!(exif.get_field(Tag::Artist, In::PRIMARY).is_some());
            assert_eq!(
                exif.get_field(Tag::Make, In::PRIMARY).is_some(),
                policy == "keep"
            );
            image::load_from_memory(&out.bytes)
                .unwrap_or_else(|err| panic!("{format}/{policy}: {err}"));
        }
    }
}

#[test]
fn embedded_rgb_profiles_convert_the_actual_pixel_and_preserve_alpha() {
    use img_parts::ImageICC;
    use moxcms::{ColorProfile, Layout, TransformOptions};
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("profile.png");
    let source = [65, 127, 185, 140];
    for profile in [
        ColorProfile::new_display_p3(),
        ColorProfile::new_adobe_rgb(),
    ] {
        let mut bytes = Cursor::new(vec![]);
        DynamicImage::ImageRgba8(RgbaImage::from_pixel(1, 1, Rgba(source)))
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let mut png = Png::from_bytes(bytes.into_inner().into()).unwrap();
        let profile = profile.encode().unwrap();
        png.set_icc_profile(Some(profile.clone().into()));
        fs::write(&p, png.encoder().bytes()).unwrap();
        let actual = convert(&p, &rules()).unwrap();
        let actual = image::load_from_memory(&actual.bytes).unwrap().into_rgba8();
        let xform = ColorProfile::new_from_slice(&profile)
            .unwrap()
            .create_transform_8bit(
                Layout::Rgb,
                &ColorProfile::new_srgb(),
                Layout::Rgb,
                TransformOptions::default(),
            )
            .unwrap();
        let mut expected = [0u8; 3];
        xform.transform(&source[..3], &mut expected).unwrap();
        assert_ne!(expected, source[..3]);
        assert_eq!(
            actual.get_pixel(0, 0).0,
            [expected[0], expected[1], expected[2], 140]
        );
    }
}

#[test]
#[ignore = "48 MP Windows codec regression; run explicitly"]
fn smartphone_48mp_portrait_uses_reduced_idct_then_rotation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("phone.jpg");
    let image = image::RgbImage::from_fn(8_000, 6_000, |_, y| {
        if y < 3_000 {
            image::Rgb([230, 30, 20])
        } else {
            image::Rgb([20, 35, 232])
        }
    });
    let mut jpeg = vec![];
    jpeg_encoder::Encoder::new(&mut jpeg, 75)
        .encode(image.as_raw(), 8000, 6000, jpeg_encoder::ColorType::Rgb)
        .unwrap();
    drop(image);
    let mut jpeg = img_parts::jpeg::Jpeg::from_bytes(jpeg.into()).unwrap();
    jpeg.set_exif(Some(
        b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0"
            .as_slice()
            .to_vec()
            .into(),
    ));
    fs::write(&path, jpeg.encoder().bytes()).unwrap();
    for format in ["jpeg", "webp"] {
        let out = convert(
            &path,
            &Rules {
                resize: Resize::LongEdge { pixels: 1200 },
                format: format.into(),
                ..rules()
            },
        )
        .unwrap();
        let decoded = image::load_from_memory(&out.bytes).unwrap().into_rgb8();
        assert_eq!(decoded.dimensions(), (900, 1200));
        assert!(decoded.get_pixel(130, 600)[2] > 200);
        assert!(decoded.get_pixel(770, 600)[0] > 200);
    }
}

#[test]
fn sample_estimates_keep_full_output_dimensions_and_exact_constraints() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("estimate.png");
    fs::write(&path, synthetic(1200, 100)).unwrap();
    let rule = Rules {
        format: "jpeg".into(),
        ..rules()
    };
    let est = image_batch_lib::pipeline::estimate(&path, &rule, &|| false).unwrap();
    assert_eq!((est.width, est.height), (1200, 100));
    assert!(est.note.as_deref().unwrap().contains("768"));
    let guarded = Rules {
        guard_growth: true,
        ..rule
    };
    let est = image_batch_lib::pipeline::estimate(&path, &guarded, &|| false).unwrap();
    let actual = convert(&path, &guarded).unwrap().estimate;
    assert_eq!(est.predicted, actual.predicted);
    assert_eq!(est.estimated_bytes, actual.estimated_bytes);
}

#[test]
fn large_four_channel_jpeg_uses_the_full_decoder_for_sampled_estimates() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("print.jpg");
    let (w, h) = (6000, 4000);
    let encoder = jpeg_encoder::Encoder::new(
        std::io::BufWriter::new(fs::File::create(&path).unwrap()),
        80,
    );
    encoder
        .encode(
            &vec![64; usize::from(w) * usize::from(h) * 4],
            w,
            h,
            jpeg_encoder::ColorType::CmykAsYcck,
        )
        .unwrap();
    let rules = Rules {
        format: "jpeg".into(),
        guard_growth: true,
        ..rules()
    };
    let est = image_batch_lib::pipeline::estimate(&path, &rules, &|| false).unwrap();
    assert_eq!((est.width, est.height), (u32::from(w), u32::from(h)));
    assert!(est.note.as_deref().is_some_and(|n| n.contains("768")));
    assert!(est.estimated_bytes.is_some_and(|n| n > 0));
    let thumb = image::load_from_memory(&thumbnail(&path, 160).unwrap()).unwrap();
    assert_eq!((thumb.width(), thumb.height()), (160, 107));
}

#[test]
fn strip_reads_orientation_from_incomplete_exif_in_a_jpeg() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("orientation.jpg");
    let mut encoded = vec![];
    jpeg_encoder::Encoder::new(&mut encoded, 85)
        .encode(&[32; 18], 3, 2, jpeg_encoder::ColorType::Rgb)
        .unwrap();
    let mut jpeg = img_parts::jpeg::Jpeg::from_bytes(encoded.into()).unwrap();
    // The first entry is complete, but the claimed second IFD entry is missing.
    jpeg.set_exif(Some(
        b"II\x2a\0\x08\0\0\0\x02\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0"
            .as_slice()
            .into(),
    ));
    fs::write(&path, jpeg.encoder().bytes()).unwrap();
    let out = convert(&path, &rules()).unwrap();
    assert_eq!((out.estimate.width, out.estimate.height), (2, 3));
    assert!(Png::from_bytes(out.bytes.into()).unwrap().exif().is_none());
    assert!(thumbnail(&path, 160).is_ok());
    assert!(image_batch_lib::pipeline::estimate(&path, &rules(), &|| false).is_ok());
    for policy in ["keep", "copyright"] {
        assert_eq!(
            convert(
                &path,
                &Rules {
                    metadata: policy.into(),
                    ..rules()
                }
            )
            .err()
            .unwrap()
            .code,
            "metadataUnsupported"
        );
    }
}

#[test]
fn gray_icc_converts_linear_gray_to_srgb_and_preserves_alpha() {
    use img_parts::ImageICC;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("gray.png");
    let image = image::GrayAlphaImage::from_pixel(3, 2, image::LumaA([64, 73]));
    image.save(&path).unwrap();
    let mut png = Png::from_bytes(fs::read(&path).unwrap().into()).unwrap();
    png.set_icc_profile(Some(
        moxcms::ColorProfile::new_gray_with_gamma(1.0)
            .encode()
            .unwrap()
            .into(),
    ));
    fs::write(&path, png.encoder().bytes()).unwrap();
    let result = convert(&path, &rules()).unwrap();
    let converted = image::load_from_memory(&result.bytes)
        .unwrap()
        .into_luma_alpha8();
    let [gray, alpha] = converted.get_pixel(0, 0).0;
    assert!(gray.abs_diff(137) <= 2, "linear 64 became {gray}");
    assert_eq!(alpha, 73);
}

#[test]
fn guarded_sample_compares_full_estimate_with_input_size() {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::{ExtendedColorType, ImageEncoder};
    use image_batch_lib::pipeline::estimate;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("flat.png");
    let mut original = vec![];
    PngEncoder::new_with_quality(&mut original, CompressionType::Best, FilterType::NoFilter)
        .write_image(&vec![0; 1200 * 800], 1200, 800, ExtendedColorType::L8)
        .unwrap();
    fs::write(&path, &original).unwrap();
    for (format, growth_action) in [("png", "keepOriginal"), ("jpeg", "skipGrowth")] {
        let rule = Rules {
            format: format.into(),
            ..rules()
        };
        let sample = estimate(&path, &rule, &|| false).unwrap();
        let extrapolated = sample.estimated_bytes.unwrap();
        let guarded = estimate(
            &path,
            &Rules {
                guard_growth: true,
                ..rule
            },
            &|| false,
        )
        .unwrap();
        assert_eq!((guarded.width, guarded.height), (1200, 800));
        assert!(guarded.note.unwrap().contains("768"));
        assert!(extrapolated >= original.len() as u64);
        assert_eq!(guarded.predicted, growth_action);
        assert_eq!(
            guarded.estimated_bytes,
            Some(if growth_action == "keepOriginal" {
                original.len() as u64
            } else {
                extrapolated
            })
        );
    }
}

#[test]
fn png_density_is_preserved_in_png_and_allows_cross_format_conversion() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("density.png");
    let density = [0, 0, 14, 196, 0, 0, 14, 196, 1];
    let mut png = Png::from_bytes(synthetic(8, 8).into()).unwrap();
    png.chunks_mut().insert(
        1,
        PngChunk::new(*b"pHYs", density.as_slice().to_vec().into()),
    );
    fs::write(&path, png.encoder().bytes()).unwrap();
    for format in ["png", "webp", "jpeg"] {
        let mut rule = Rules {
            metadata: "keep".into(),
            format: format.into(),
            ..rules()
        };
        if format == "webp" {
            rule.compression = Compression::Lossless;
        }
        let result = convert(&path, &rule).unwrap();
        image::load_from_memory(&result.bytes).unwrap();
        if format == "png" {
            let output = Png::from_bytes(result.bytes.into()).unwrap();
            assert_eq!(
                output.chunk_by_type(*b"pHYs").unwrap().contents().as_ref(),
                density
            );
        }
    }
}

#[test]
fn pad_fills_only_margins_and_keeps_transparent_source_pixels() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("center.png");
    RgbaImage::from_pixel(2, 2, Rgba([250, 30, 20, 0]))
        .save(&path)
        .unwrap();
    for format in ["png", "webp"] {
        let rule = Rules {
            format: format.into(),
            compression: Compression::Lossless,
            resize: Resize::Pad {
                width: 4,
                height: 4,
            },
            background_rgb: [30, 55, 80],
            ..rules()
        };
        let output = image::load_from_memory(&convert(&path, &rule).unwrap().bytes)
            .unwrap()
            .into_rgba8();
        assert_eq!(output.get_pixel(0, 0).0, [30, 55, 80, 255]);
        assert_eq!(output.get_pixel(1, 1)[3], 0);
    }
}
