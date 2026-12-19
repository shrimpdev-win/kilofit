use super::*;
use std::{fs::File, io::BufWriter, path::Path};

pub(super) fn p6(dir: &Path) -> PresetDraft {
    crate::storage::Storage::open(dir.join("settings"))
        .unwrap()
        .presets()
        .unwrap()
        .items
        .into_iter()
        .find(|p| p.id == "P6")
        .unwrap()
        .draft
}

// A procedural scanline source keeps the regression fixture below one MCU row
// of memory during generation, even when exercising 48MP native-size output.
struct Photo(u16, u16);
impl jpeg_encoder::ImageBuffer for Photo {
    fn get_jpeg_color_type(&self) -> jpeg_encoder::JpegColorType {
        jpeg_encoder::JpegColorType::Ycbcr
    }
    fn width(&self) -> u16 {
        self.0
    }
    fn height(&self) -> u16 {
        self.1
    }
    fn fill_buffers(&self, y: u16, buffers: &mut [Vec<u8>; 4]) {
        for x in 0..self.0 {
            // A smooth tonal range plus fine detail yields a larger Q98
            // original and a measurably smaller P6 output at Q82.
            buffers[0].push((x / 8).wrapping_add(y / 8).wrapping_add((x ^ y) % 17) as u8);
            buffers[1].push(125);
            buffers[2].push(132);
        }
    }
}
fn write_photo(path: &Path, (w, h): (u16, u16)) {
    let file = BufWriter::new(File::create(path).unwrap());
    jpeg_encoder::Encoder::new(file, 98)
        .encode_image(Photo(w, h))
        .unwrap();
}
fn run_p6(sizes: &[(u16, u16)]) {
    let temp = tempfile::tempdir().unwrap();
    let inputs = Inputs::default();
    let queue_id = inputs.queue_id();
    let paths = sizes
        .iter()
        .map(|&(w, h)| {
            let path = temp.path().join(format!("photo-{w}.jpg"));
            write_photo(&path, (w, h));
            path
        })
        .collect();
    let imported = inputs.import(&queue_id, paths, false).unwrap();
    assert_eq!(imported.added, sizes.len());
    let sources = inputs.all_sources();
    let preset = p6(temp.path());
    let rules = preset.rules;
    // Fix the shared limit at its floor so the result never depends on the
    // memory this PC has free: a large photo must still run alone.
    let budget = Budget::with_probe(|| memory::limit_for_available(0));
    let mut estimates = HashMap::new();
    for src in &sources {
        let e = crate::preview::estimate(&budget, src, &rules, &|| false).unwrap();
        assert_eq!(e.predicted, "write", "{e:?}");
        assert_eq!((e.width, e.height), (src.item.width, src.item.height));
        estimates.insert(src.item.id.clone(), e);
    }
    let dest: Destination = serde_json::from_value(json!({
        "folderId":null,"folderPath":null,"pattern":preset.pattern,"preserveTree":false,
        "collision":"number","replaceSource":false
    }))
    .unwrap();
    let root = inputs.output_dir(&queue_id, &dest).unwrap();
    let journal = output::Journal::open(temp.path()).unwrap();
    let targets = Targets::new(root.clone(), dest.clone(), &sources, journal).unwrap();
    let rows = sources.iter().map(waiting).collect();
    let plan = Arc::new(Plan {
        queue_id,
        queue_revision: 0,
        sources,
        rules,
        dest,
        root: root.clone(),
        targets,
        needs_approval: false,
        row_errors: HashMap::new(),
        approval_paths: vec![],
    });
    let job = Job::new(new_id(), plan, rows, (0..sizes.len()).collect());
    job.worker(&budget, &inputs, false);
    let state = lock(&job.state);
    assert_eq!(state.state.state, "completed");
    for row in &state.rows {
        assert_eq!(row.outcome, "written", "{row:?}");
        let estimate = &estimates[&row.id];
        let path = root.join(row.output_name.as_ref().unwrap());
        assert_eq!(
            image::image_dimensions(&path).unwrap(),
            (estimate.width, estimate.height)
        );
        let n = std::fs::metadata(&path).unwrap().len();
        assert!(estimate.note.as_deref().unwrap_or_default().contains("768"));
        assert!(
            estimate
                .estimated_bytes
                .is_some_and(|size| size > 0 && size < row.input_bytes)
        );
        assert_eq!(Some(n), row.output_bytes);
        assert!(n < row.input_bytes);
        let after = pipeline::thumbnail_bytes(std::fs::read(path).unwrap(), 160).unwrap();
        assert_eq!(
            image::guess_format(&after).unwrap(),
            image::ImageFormat::Png
        );
        let thumb = image::load_from_memory(&after).unwrap();
        let expected = pipeline::dimensions(
            estimate.width,
            estimate.height,
            &Resize::LongEdge { pixels: 160 },
            true,
        )
        .unwrap();
        assert_eq!((thumb.width(), thumb.height()), expected);
    }
}

#[test]
fn p6_estimates_and_writes_native_16mp_and_24mp_jpegs() {
    run_p6(&[(4608, 3456), (6000, 4000)]);
}

#[test]
fn progressive_jpeg_thumbnails_reserve_full_frame_coefficients() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("progressive.jpg");
    let mut encoder = jpeg_encoder::Encoder::new(File::create(&path).unwrap(), 85);
    encoder.set_progressive(true);
    encoder.encode_image(Photo(64, 32)).unwrap();
    let inputs = Inputs::default();
    inputs
        .import(&inputs.queue_id(), vec![path], false)
        .unwrap();
    let mut src = inputs.all_sources().pop().unwrap();
    assert!(src.jpeg_progressive);
    assert_eq!(src.jpeg_channels, 3);
    assert_eq!(src.jpeg_coefficient_bytes, 64 * 32 * 3); // 4:2:0 at Q85
    src.item.width = 8000;
    src.item.height = 6000;
    src.jpeg_coefficient_bytes = 48_000_000 * 3;
    let progressive = cost(&src, (160, 120), None);
    assert!(progressive >= 48_000_000 * 3 * 2);
    src.jpeg_progressive = false;
    let baseline = cost(&src, (160, 120), None);
    assert!(baseline >= src.jpeg_coefficient_bytes && baseline < 192 << 20);
    assert!(progressive < 480 << 20);
}

#[test]
fn four_channel_jpeg_reserves_full_raster_and_resampling_for_small_outputs() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("four-channel.jpg");
    jpeg_encoder::Encoder::new(File::create(&path).unwrap(), 85)
        .encode(&[127; 16 * 16 * 4], 16, 16, jpeg_encoder::ColorType::Cmyk)
        .unwrap();
    let inputs = Inputs::default();
    inputs
        .import(&inputs.queue_id(), vec![path], false)
        .unwrap();
    let mut src = inputs.all_sources().pop().unwrap();
    assert_eq!(src.jpeg_channels, 4);
    src.item.width = 6000;
    src.item.height = 4000;
    // A full RGB raster and its linear-u16 copy coexist before filtering.
    let minimum = 6000 * 4000 * (3 + 6);
    let rules = p6(temp.path()).rules;
    for bytes in [
        cost(&src, (160, 107), None),
        cost(&src, (768, 512), Some(&rules)),
    ] {
        assert!(bytes >= minimum);
        assert!(
            Budget::with_probe(|| 128 << 20)
                .try_reserve(bytes)
                .is_none()
        );
        assert!(
            Budget::with_probe(|| 480 << 20)
                .try_reserve(bytes)
                .is_some()
        );
    }
}
#[test]
fn large_photos_run_alone_when_little_memory_is_available() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("header.jpg");
    write_photo(&path, (16, 16));
    let inputs = Inputs::default();
    inputs
        .import(&inputs.queue_id(), vec![path], false)
        .unwrap();
    let mut src = inputs.all_sources().pop().unwrap();
    let p6 = p6(temp.path()).rules;
    let long_edge = Rules {
        resize: Resize::LongEdge { pixels: 1200 },
        ..p6.clone()
    };
    // Available RAM of 512MiB leaves the shared limit at its 128MiB floor.
    let floor = memory::limit_for_available(512 << 20);
    assert_eq!(floor, 128 << 20);
    let budget = Budget::with_probe(|| memory::limit_for_available(512 << 20));
    for ((w, h), bytes, rules) in [
        ((4608, 3456), 6 << 20, &p6),
        ((6000, 4000), 9 << 20, &p6),
        ((8000, 6000), 12 << 20, &long_edge),
        ((8000, 6000), 12 << 20, &p6),
    ] {
        src.item.width = w;
        src.item.height = h;
        src.item.bytes = bytes;
        let out = pipeline::dimensions(w, h, &rules.resize, rules.prevent_upscale).unwrap();
        let need = cost(&src, out, Some(rules));
        assert!(need <= memory::SINGLE_LIMIT, "{w}x{h} {out:?}: {need}");
        let permit = budget
            .reserve(need, || false)
            .unwrap_or_else(|e| panic!("{w}x{h} {out:?}: {e:?}"));
        if need > floor {
            // Running alone above the shared limit admits nothing else.
            assert!(budget.try_reserve(1).is_none(), "{w}x{h} {out:?}");
        }
        drop(permit);
        assert!(budget.try_reserve(floor).is_some());
    }
    // 24MP at native size is the case that used to fail with memoryLimit.
    src.item.width = 6000;
    src.item.height = 4000;
    src.item.bytes = 9 << 20;
    assert!(cost(&src, (6000, 4000), Some(&p6)) > floor);
}

#[test]
#[ignore = "full-size 48MP camera JPEG estimate and batch"]
fn p6_estimates_and_writes_native_48mp_jpeg() {
    run_p6(&[(8000, 6000)]);
}

#[test]
fn p6_admits_48mp_and_refuses_oversized_headers_and_compressed_inputs() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("header.jpg");
    write_photo(&path, (16, 16));
    let inputs = Inputs::default();
    inputs
        .import(&inputs.queue_id(), vec![path], false)
        .unwrap();
    let mut src = inputs.all_sources().pop().unwrap();
    let budget = Budget::with_probe(|| 480 << 20);
    let r = p6(temp.path()).rules;
    src.item.width = 8000;
    src.item.height = 6000;
    src.item.bytes = 12 << 20;
    let bytes = cost(&src, (8000, 6000), Some(&r));
    let permit = budget.try_reserve(bytes).expect("48MP P6 admission");
    assert!(budget.try_reserve(bytes).is_none());
    drop(permit);
    assert!(budget.try_reserve(480 << 20).is_some());
    src.item.height = 15_000;
    assert!(budget.try_reserve(cost(&src, (100, 100), None)).is_none());
    src.item.height = 6000;
    src.item.bytes = (96 << 20) + 1;
    assert!(
        budget
            .try_reserve(cost(&src, (8000, 6000), Some(&r)))
            .is_none()
    );
}
