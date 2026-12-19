use super::*;
use image::{ImageFormat, Rgb, RgbImage};
use tempfile::tempdir;

fn write_camera_jpeg(path: &std::path::Path, width: u16, height: u16) {
    use exif::{Field, In, Tag, Value};
    use std::io::{BufWriter, Cursor};

    let fields = [
        (Tag::Copyright, b"Test photographer".as_slice()),
        (Tag::ImageDescription, b"Camera fixture".as_slice()),
    ]
    .map(|(tag, text)| Field {
        tag,
        ifd_num: In::PRIMARY,
        value: Value::Ascii(vec![text.to_vec()]),
    });
    let mut writer = exif::experimental::Writer::new();
    for field in &fields {
        writer.push_field(field);
    }
    let mut tiff = Cursor::new(Vec::new());
    writer.write(&mut tiff, true).unwrap();
    let mut app1 = b"Exif\0\0".to_vec();
    app1.extend(tiff.into_inner());

    // Fine texture survives quality 95 but compresses away at lower quality.
    // Each source starts above 1 MB and can reach the target without resizing.
    const TEXTURE: [u8; 8] = [0, 4, 0, 7, 1, 0, 6, 2];
    let row: Vec<u8> = (0..width)
        .flat_map(|x| {
            let level = 100 + ((x / 32) % 18) as u8 + TEXTURE[usize::from(x) % 8];
            [level, level + 18, level + 31]
        })
        .collect();
    let file = BufWriter::new(std::fs::File::create(path).unwrap());
    let mut encoder = jpeg_encoder::Encoder::new(file, 98);
    encoder.add_app_segment(1, &app1).unwrap();
    encoder
        .encode(
            &row.repeat(usize::from(height)),
            width,
            height,
            jpeg_encoder::ColorType::Rgb,
        )
        .unwrap();
}

#[test]
fn large_camera_jpegs_estimate_and_write_with_six_common_settings() {
    let temp = tempdir().unwrap();
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    let paths = [(4608, 3456), (6000, 4000)].map(|(w, h)| {
        let path = temp.path().join(format!("camera-{w}.jpg"));
        write_camera_jpeg(&path, w, h);
        path
    });
    assert_eq!(
        inputs.import(&queue, paths.to_vec(), false).unwrap().added,
        2
    );
    let sources = inputs.all_sources();
    let base = p6_tests::p6(temp.path()).rules;
    let cases = [
        (
            "copyright",
            Rules {
                metadata: "copyright".into(),
                ..base.clone()
            },
        ),
        (
            "webp",
            Rules {
                format: "webp".into(),
                ..base.clone()
            },
        ),
        (
            "target",
            Rules {
                compression: Compression::Target {
                    max_bytes: 1_000_000,
                    allow_shrink: false,
                },
                ..base.clone()
            },
        ),
        (
            "metadata",
            Rules {
                metadata: "keep".into(),
                ..base.clone()
            },
        ),
        (
            "percent",
            Rules {
                resize: Resize::Percent { value: 100.0 },
                ..base.clone()
            },
        ),
        (
            "long-edge",
            Rules {
                resize: Resize::LongEdge { pixels: 4000 },
                ..base
            },
        ),
    ];
    // Fix the shared limit at its floor so the result never depends on the
    // memory this PC has free: a large photo must still run alone.
    let budget = Budget::with_probe(|| memory::limit_for_available(0));
    let journal = output::Journal::open(temp.path()).unwrap();
    for (case, rules) in cases {
        let mut estimates = Vec::new();
        for src in &sources {
            let e = crate::preview::estimate(&budget, src, &rules, &|| false)
                .unwrap_or_else(|err| panic!("{case} {}: {err:?}", src.item.width));
            let (w, h) = (src.item.width, src.item.height);
            let expected = if case == "long-edge" {
                (4000, (4000 * h + w / 2) / w)
            } else {
                (w, h)
            };
            assert_eq!(e.predicted, "write", "{case} {w}: {e:?}");
            assert_eq!((e.width, e.height), expected, "{case} {w}");
            assert_eq!(
                e.output_format,
                if case == "webp" { "webp" } else { "jpeg" }
            );
            if case == "target" {
                assert!(src.item.bytes > 1_000_000);
                assert!((40..95).contains(&e.quality_used.unwrap()));
                assert!(e.estimated_bytes.unwrap() <= 1_000_000);
            }
            estimates.push(e);
        }
        let dest = Destination {
            folder_id: None,
            folder_path: None,
            pattern: format!("{{name}}_{case}"),
            preserve_tree: false,
            collision: "number".into(),
            replace_source: false,
        };
        let root = inputs.output_dir(&queue, &dest).unwrap();
        let targets = Targets::new(root.clone(), dest.clone(), &sources, journal.clone()).unwrap();
        let (plan, _) = build_plan(
            queue.clone(),
            1,
            sources.clone(),
            rules,
            dest,
            root.clone(),
            targets,
        )
        .unwrap();
        let rows = plan.sources.iter().map(waiting).collect();
        let job = Job::new(new_id(), plan, rows, (0..sources.len()).collect());
        job.worker(&budget, &inputs, false);
        let state = lock(&job.state);
        assert_eq!(state.state.state, "completed", "{case}");
        assert_eq!(state.rows.len(), 2);
        for (row, e) in state.rows.iter().zip(estimates) {
            assert_eq!(row.id, e.id);
            assert_eq!(row.outcome, "written", "{case}: {row:?}");
            let path = root.join(row.output_name.as_ref().unwrap());
            let bytes = std::fs::read(&path).unwrap();
            let actual_bytes = bytes.len() as u64;
            assert!(
                actual_bytes > 0 && actual_bytes < row.input_bytes,
                "{case}: {row:?}"
            );
            assert_eq!(row.output_bytes, Some(actual_bytes));
            if case == "target" {
                assert_eq!(e.estimated_bytes, Some(actual_bytes));
            } else {
                assert!(e.note.as_deref().unwrap_or_default().contains("768"));
                assert!(
                    e.estimated_bytes
                        .is_some_and(|n| n > 0 && n < row.input_bytes)
                );
            }
            assert_eq!(image::image_dimensions(path).unwrap(), (e.width, e.height));
            assert_eq!(
                image::guess_format(&bytes).unwrap(),
                if case == "webp" {
                    ImageFormat::WebP
                } else {
                    ImageFormat::Jpeg
                }
            );
            if case == "target" {
                assert!(actual_bytes <= 1_000_000);
            }
            if matches!(case, "copyright" | "metadata") {
                let metadata = exif::Reader::new()
                    .read_from_container(&mut std::io::Cursor::new(bytes))
                    .unwrap();
                assert!(
                    metadata
                        .get_field(exif::Tag::Copyright, exif::In::PRIMARY)
                        .is_some()
                );
                assert_eq!(
                    metadata
                        .get_field(exif::Tag::ImageDescription, exif::In::PRIMARY)
                        .is_some(),
                    case == "metadata"
                );
            }
        }
    }
}

#[test]
fn batch_commits_only_valid_files_and_reports_exact_bytes() {
    let tmp = tempdir().unwrap();
    let paths = ["first.png", "changed.png", "last.png", "noise.png"].map(|p| tmp.path().join(p));
    for path in &paths[..3] {
        RgbImage::from_pixel(16, 16, Rgb([250, 199, 10]))
            .save_with_format(path, ImageFormat::Png)
            .unwrap();
    }
    let mut seed = 17u32;
    RgbImage::from_fn(160, 160, |_, _| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        Rgb([seed as u8, (seed >> 9) as u8, (seed >> 20) as u8])
    })
    .save_with_format(&paths[3], ImageFormat::Png)
    .unwrap();
    let inputs = Inputs::default();
    let queue_id = inputs.queue_id();
    assert_eq!(
        inputs
            .import(&queue_id, paths.to_vec(), false)
            .unwrap()
            .added,
        4
    );
    let sources = inputs.all_sources();
    let rules: Rules = serde_json::from_value(json!({
        "resize":{"kind":"keep"},"preventUpscale":true,"filter":"lanczos3","format":"jpeg",
        "compression":{"kind":"target","maxBytes":2000,"allowShrink":false},"metadata":"strip",
        "backgroundRgb":[255,255,255],"guardGrowth":false
    }))
    .unwrap();
    let dest: Destination =
        serde_json::from_value(json!({"folderId":null,"folderPath":null,"pattern":"{name}",
        "preserveTree":false,"collision":"number","replaceSource":false}))
        .unwrap();
    let root = inputs.output_dir(&queue_id, &dest).unwrap();
    let targets = Targets::new(
        root.clone(),
        dest.clone(),
        &sources,
        output::Journal::open(tmp.path()).unwrap(),
    )
    .unwrap();
    let rows = sources.iter().map(waiting).collect();
    let p = Arc::new(Plan {
        queue_id,
        queue_revision: 0,
        sources,
        rules,
        dest,
        root: root.clone(),
        targets,
        row_errors: HashMap::new(),
        needs_approval: false,
        approval_paths: vec![],
    });
    let j = Job::new(new_id(), p.clone(), rows, (0..4).collect());
    assert_eq!(control(&j, &inputs, "pause").unwrap().state, "paused");
    assert!(j.plan.root.read_dir().is_err());
    assert_eq!(control(&j, &inputs, "resume").unwrap().state, "running");
    let abandoned = Job::new(
        new_id(),
        p.clone(),
        p.sources.iter().map(waiting).collect(),
        (0..4).collect(),
    );
    assert_eq!(
        control(&abandoned, &inputs, "cancel").unwrap().state,
        "canceled"
    );
    assert_eq!(
        summary(&lock(&abandoned.state).totals, Duration::ZERO).canceled,
        4
    );
    std::fs::write(&paths[1], b"changed after scanning").unwrap();
    let budget = Budget::new();
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| j.worker(&budget, &inputs, false));
        }
    });
    let state = lock(&j.state);
    assert_eq!(state.state.state, "completed");
    let s = summary(&state.totals, Duration::from_secs(1));
    assert_eq!((s.total, s.written, s.failed), (4, 2, 2));
    assert_eq!(state.rows[1].reason.as_deref(), Some("inputChanged"));
    assert_eq!(state.rows[3].reason.as_deref(), Some("targetUnmet"));
    assert!(state.rows[3].min_tried_bytes.unwrap() > 2000);
    let actual = std::fs::read_dir(&root)
        .unwrap()
        .map(|p| {
            let p = p.unwrap().path();
            assert_eq!(image::image_dimensions(&p).unwrap(), (16, 16));
            std::fs::metadata(p).unwrap().len()
        })
        .collect::<Vec<_>>();
    assert_eq!(actual.len(), 2);
    assert_eq!(s.output_bytes, actual.iter().sum::<u64>());
    assert_eq!(
        inputs
            .all_sources()
            .iter()
            .filter(|s| s.item.outcome == "written")
            .count(),
        2
    );
    assert!(budget.reserve(1, || false).is_ok());
}
#[test]
fn memory_budget_rejects_oversized_work_and_returns_permits_on_unwind() {
    let budget = Budget::with_limits(|| 16, 16);
    assert!(matches!(budget.reserve(17,||false),Err(e) if e.code=="memoryLimit"));
    let result = panic::catch_unwind(|| {
        let _permit = budget.reserve(12, || false).unwrap();
        assert!(budget.try_reserve(5).is_none());
        assert!(budget.try_reserve(4).is_some());
        panic!("injected codec panic");
    });
    assert!(result.is_err());
    assert!(budget.try_reserve(16).is_some());
    assert!(matches!(budget.reserve(16,||true),Err(e) if e.code=="canceled"));
}

#[test]
fn an_invalid_expanded_name_fails_only_its_row() {
    let tmp = tempdir().unwrap();
    let paths = ["trip..2024.jpg", "ON.jpg"].map(|n| tmp.path().join(n));
    for path in &paths {
        RgbImage::from_pixel(16, 16, Rgb([120, 40, 200]))
            .save(path)
            .unwrap();
    }
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    inputs.import(&queue, paths.to_vec(), false).unwrap();
    let sources = inputs.all_sources();
    let rules: Rules = serde_json::from_value(json!({
        "resize":{"kind":"keep"}, "preventUpscale":true, "filter":"lanczos3",
        "format":"jpeg", "compression":{"kind":"quality","quality":80},
        "metadata":"strip", "backgroundRgb":[255,255,255], "guardGrowth":false
    }))
    .unwrap();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"C{name}", "collision":"number", "replaceSource":false, "preserveTree":false
    }))
    .unwrap();
    let root = inputs.output_dir(&queue, &dest).unwrap();
    let journal = output::Journal::open(tmp.path()).unwrap();
    let targets = Targets::new(root.clone(), dest.clone(), &sources, journal).unwrap();
    let (plan, view) = build_plan(queue, 1, sources, rules, dest, root.clone(), targets).unwrap();
    assert_eq!(view.target_count, 2);
    assert_eq!(view.warnings.len(), 1);
    assert!(view.warnings[0].contains("ON.jpg"));
    assert_eq!(view.examples.len(), 1);
    let rows = plan.sources.iter().map(waiting).collect();
    let job = Job::new(new_id(), plan, rows, (0..2).collect());
    job.worker(&Budget::new(), &inputs, false);
    let state = lock(&job.state);
    assert_eq!(state.state.state, "completed");
    assert_eq!(state.rows[0].outcome, "written");
    assert_eq!(state.rows[1].reason.as_deref(), Some("invalidPattern"));
    assert!(root.join("Ctrip..2024.jpg").is_file());
}

#[test]
fn source_replacement_approval_lists_only_rows_with_matching_formats() {
    let tmp = tempdir().unwrap();
    let paths = ["source.jpg", "other.png"].map(|n| tmp.path().join(n));
    for path in &paths {
        RgbImage::from_pixel(16, 16, Rgb([120, 40, 200]))
            .save(path)
            .unwrap();
    }
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    inputs.import(&queue, paths.to_vec(), false).unwrap();
    let sources = inputs.all_sources();
    let rules: Rules = serde_json::from_value(json!({
        "resize":{"kind":"keep"}, "preventUpscale":true, "filter":"lanczos3",
        "format":"jpeg", "compression":{"kind":"quality","quality":80},
        "metadata":"strip", "backgroundRgb":[255,255,255], "guardGrowth":false
    }))
    .unwrap();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"{name}", "collision":"overwrite", "replaceSource":true, "preserveTree":false
    }))
    .unwrap();
    let root = inputs.output_dir(&queue, &dest).unwrap();
    let journal = output::Journal::open(tmp.path()).unwrap();
    let targets = Targets::new(root.clone(), dest.clone(), &sources, journal).unwrap();
    let (plan, view) = build_plan(queue, 1, sources, rules, dest, root, targets).unwrap();
    assert!(view.requires_replace_approval);
    assert_eq!(view.conflicts.len(), 1);
    assert!(view.conflicts[0].ends_with("source.jpg"));
    assert_eq!(
        plan.row_errors[&(1, PathBuf::from("other.jpg"))].code,
        "sourceFormatMismatch"
    );
    let before = std::fs::read(&paths[1]).unwrap();
    let rows = plan.sources.iter().map(waiting).collect();
    let job = Job::new(new_id(), plan, rows, (0..2).collect());
    job.worker(&Budget::new(), &inputs, true);
    let state = lock(&job.state);
    assert_eq!(state.rows[0].outcome, "written");
    assert_eq!(
        state.rows[1].reason.as_deref(),
        Some("sourceFormatMismatch")
    );
    assert_eq!(std::fs::read(&paths[1]).unwrap(), before);
}

#[test]
fn work_above_the_shared_limit_runs_alone_and_is_not_starved() {
    let budget = Budget::with_limits(|| 100, 300);
    assert!(matches!(budget.reserve(301,||false),Err(e) if e.code=="memoryLimit"));
    let small = budget.reserve(60, || false).unwrap();
    // A canceled exclusive waiter leaves no drain behind.
    let calls = AtomicUsize::new(0);
    let once = || calls.fetch_add(1, Ordering::Relaxed) > 0;
    assert!(matches!(budget.reserve(300,once),Err(e) if e.code=="canceled"));
    assert_eq!(budget.exclusive_waiters(), 0);
    std::thread::scope(|s| {
        let large = s.spawn(|| {
            let permit = budget.reserve(300, || false).unwrap();
            assert!(budget.try_reserve(1).is_none());
            drop(permit);
        });
        while budget.exclusive_waiters() == 0 {
            std::thread::yield_now();
        }
        // New work that would fit still waits until the large one has run.
        let calls = AtomicUsize::new(0);
        let once = || calls.fetch_add(1, Ordering::Relaxed) > 0;
        assert!(matches!(budget.reserve(1,once),Err(e) if e.code=="canceled"));
        drop(small);
        large.join().unwrap();
    });
    assert_eq!(budget.exclusive_waiters(), 0);
    assert!(budget.try_reserve(100).is_some());
}

#[test]
fn an_idle_budget_goes_to_the_exclusive_waiter_before_new_small_work() {
    let budget = Budget::with_limits(|| 100, 300);
    // An idle budget with an exclusive waiter that has not yet woken up.
    budget.set_exclusive_waiters(1);
    let calls = AtomicUsize::new(0);
    let once = || calls.fetch_add(1, Ordering::Relaxed) > 0;
    assert!(matches!(budget.reserve(10,once),Err(e) if e.code=="canceled"));
    assert!(budget.try_reserve(10).is_none());
    budget.set_exclusive_waiters(0);
    drop(budget.reserve(10, || false).unwrap());

    // With real threads: small work queued behind the large photo is
    // admitted only after the large photo has run, never at the idle moment.
    let (sent, order) = std::sync::mpsc::channel();
    let small = budget.reserve(60, || false).unwrap();
    std::thread::scope(|s| {
        let large = s.spawn(|| {
            let permit = budget.reserve(300, || false).unwrap();
            sent.send("large").unwrap();
            drop(permit);
        });
        while budget.exclusive_waiters() == 0 {
            std::thread::yield_now();
        }
        let next = s.spawn(|| {
            let permit = budget.reserve(10, || false).unwrap();
            sent.send("small").unwrap();
            drop(permit);
        });
        drop(small);
        large.join().unwrap();
        next.join().unwrap();
    });
    assert_eq!(order.try_iter().collect::<Vec<_>>(), ["large", "small"]);
    assert_eq!(budget.exclusive_waiters(), 0);
}

#[test]
fn idle_budget_refreshes_after_a_low_memory_start() {
    assert_eq!(memory::limit_for_available(1), 128 << 20);
    assert_eq!(memory::limit_for_available(u64::MAX), 480 << 20);
    static PROBES: AtomicUsize = AtomicUsize::new(0);
    let budget = Budget::with_probe(|| {
        if PROBES.fetch_add(1, Ordering::Relaxed) == 0 {
            128 << 20
        } else {
            480 << 20
        }
    });
    let permit = budget.reserve(300 << 20, || false).unwrap();
    assert!(budget.try_reserve(181 << 20).is_none());
    drop(permit);
    assert!(budget.try_reserve(480 << 20).is_some());
}

#[test]
fn plan_warns_about_overlapping_output_names_before_any_writes() {
    let tmp = tempdir().unwrap();
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    let mut paths = Vec::new();
    for folder in ["first", "second"] {
        let dir = tmp.path().join(folder);
        std::fs::create_dir(&dir).unwrap();
        let name = if cfg!(windows) && folder == "first" {
            "PHOTO.png"
        } else {
            "photo.png"
        };
        let path = dir.join(name);
        RgbImage::from_pixel(16, 16, Rgb([60, 70, 80]))
            .save(&path)
            .unwrap();
        paths.push(path);
    }
    inputs.import(&queue, paths, false).unwrap();
    let sources = inputs.all_sources();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"{name}", "collision":"number", "replaceSource":false, "preserveTree":false
    }))
    .unwrap();
    let root = tmp.path().join("output");
    let targets = Targets::new(
        root.clone(),
        dest.clone(),
        &sources,
        output::Journal::open(tmp.path()).unwrap(),
    )
    .unwrap();
    let (_, view) = build_plan(
        queue,
        1,
        sources,
        p6_tests::p6(tmp.path()).rules,
        dest,
        root.clone(),
        targets,
    )
    .unwrap();
    assert_eq!(view.warnings.len(), 1);
    assert!(view.warnings[0].to_lowercase().contains("photo."));
    assert!(!view.requires_overwrite_confirm && !root.exists());
}

#[test]
fn comparison_pairs_evict_atomically_and_keep_the_last_six_pairs() {
    let previews = crate::preview::Previews::new().unwrap();
    let mut png = std::io::Cursor::new(Vec::new());
    RgbImage::from_pixel(2, 3, Rgb([1, 2, 3]))
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    let png = png.into_inner();
    let pairs: Vec<_> = (0..7)
        .map(|rev| previews.cache_pair(png.clone(), png.clone(), rev).unwrap())
        .collect();
    for (index, pair) in pairs.iter().enumerate() {
        for image in pair {
            let id = image.url.rsplit('/').next().unwrap();
            assert_eq!(
                previews.comparison(id).as_ref(),
                (index > 0).then_some(&png)
            );
        }
    }
}

#[test]
fn shrink_candidate_overwrite_requires_approval_and_an_unchanged_target() {
    let tmp = tempdir().unwrap();
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    let source = tmp.path().join("source.png");
    RgbImage::from_pixel(100, 60, Rgb([60, 70, 80]))
        .save(&source)
        .unwrap();
    inputs.import(&queue, vec![source], false).unwrap();
    let sources = inputs.all_sources();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"{width}", "collision":"overwrite", "replaceSource":false, "preserveTree":false
    }))
    .unwrap();
    let rules = Rules {
        format: "jpeg".into(),
        resize: Resize::Width { pixels: 100 },
        compression: Compression::Target {
            max_bytes: 2048,
            allow_shrink: true,
        },
        ..p6_tests::p6(tmp.path()).rules
    };
    let root = inputs.output_dir(&queue, &dest).unwrap();
    std::fs::create_dir(&root).unwrap();
    let target = root.join("85.jpg");
    std::fs::write(&target, b"before").unwrap();
    let journal = output::Journal::open(tmp.path()).unwrap();
    let make_plan = || {
        let targets = Targets::new(root.clone(), dest.clone(), &sources, journal.clone()).unwrap();
        build_plan(
            queue.clone(),
            1,
            sources.clone(),
            rules.clone(),
            dest.clone(),
            root.clone(),
            targets,
        )
        .unwrap()
    };
    let (plan, view) = make_plan();
    assert!(view.requires_overwrite_confirm);
    assert_eq!(view.conflicts, [crate::inputs::fs::display(&target)]);
    assert_eq!(
        plan.targets
            .write(&sources[0], "85.jpg", b"approved", false)
            .unwrap_err()
            .code,
        "approvalRequired"
    );
    assert_eq!(
        plan.targets
            .write(&sources[0], "85.jpg", b"approved", true)
            .unwrap(),
        Some(target.clone())
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"approved");

    let (next, _) = make_plan();
    std::fs::write(&target, b"external update after planning").unwrap();
    assert_eq!(
        next.targets
            .write(&sources[0], "85.jpg", b"stale", true)
            .unwrap_err()
            .code,
        "targetChanged"
    );
    assert_eq!(
        std::fs::read(target).unwrap(),
        b"external update after planning"
    );
}

#[test]
fn output_protection_uses_only_the_encoded_dimensions() {
    let tmp = tempdir().unwrap();
    let output = tmp.path().join("out");
    std::fs::create_dir(&output).unwrap();
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    let source = tmp.path().join("photo.png");
    RgbImage::from_pixel(100, 60, Rgb([2, 100, 71]))
        .save(&source)
        .unwrap();
    inputs.import(&queue, vec![source], false).unwrap();
    let selected = inputs.all_sources();
    let shrink_target = output.join("85.jpg");
    RgbImage::from_pixel(1, 1, Rgb([2, 4, 9]))
        .save(&shrink_target)
        .unwrap();
    inputs
        .import(&queue, vec![shrink_target.clone()], false)
        .unwrap();
    let protected_bytes = std::fs::read(&shrink_target).unwrap();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"{width}", "collision":"overwrite", "replaceSource":false, "preserveTree":false
    }))
    .unwrap();
    let rules = Rules {
        format: "jpeg".into(),
        guard_growth: false,
        resize: Resize::Width { pixels: 100 },
        compression: Compression::Target {
            max_bytes: 65_536,
            allow_shrink: true,
        },
        ..p6_tests::p6(tmp.path()).rules
    };
    let journal = output::Journal::open(tmp.path()).unwrap();
    let make_job = || {
        let targets = Targets::new(
            output.clone(),
            dest.clone(),
            &inputs.all_sources(),
            journal.clone(),
        )
        .unwrap();
        let (plan, view) = build_plan(
            queue.clone(),
            0,
            selected.clone(),
            rules.clone(),
            dest.clone(),
            output.clone(),
            targets,
        )
        .unwrap();
        assert!(
            view.warnings
                .iter()
                .any(|warning| warning.contains("85.jpg"))
        );
        assert!(!view.requires_overwrite_confirm);
        Job::new(
            new_id(),
            plan,
            selected.iter().map(waiting).collect(),
            (0..1).collect(),
        )
    };
    let budget = Budget::new();
    let row = make_job().compute(&budget, 0, false).unwrap();
    assert_eq!(row.outcome, "written");
    assert_eq!(row.width, Some(100));
    assert_eq!(std::fs::read(&shrink_target).unwrap(), protected_bytes);

    let actual_target = output.join("100.jpg");
    inputs
        .import(&queue, vec![actual_target.clone()], false)
        .unwrap();
    let before = std::fs::read(&actual_target).unwrap();
    assert_eq!(
        make_job().compute(&budget, 0, true).unwrap_err().code,
        "sourceProtected"
    );
    assert_eq!(std::fs::read(actual_target).unwrap(), before);
}

#[test]
fn incompatible_journal_rejects_planning_and_blocks_an_existing_job() {
    let tmp = tempdir().unwrap();
    let inputs = Inputs::default();
    let queue = inputs.queue_id();
    let src = tmp.path().join("src.jpg");
    RgbImage::from_pixel(16, 16, Rgb([80, 30, 10]))
        .save(&src)
        .unwrap();
    inputs.import(&queue, vec![src], false).unwrap();
    let sources = inputs.all_sources();
    let dest: Destination = serde_json::from_value(json!({
        "pattern":"{name}", "collision":"number", "replaceSource":false, "preserveTree":false
    }))
    .unwrap();
    let root = tmp.path().join("out");
    let rules = Rules {
        guard_growth: false,
        ..p6_tests::p6(tmp.path()).rules
    };
    let journal = output::Journal::open(tmp.path()).unwrap();
    journal.check_version().unwrap();
    let targets = Targets::new(root.clone(), dest.clone(), &sources, journal.clone()).unwrap();
    let (plan, _) = build_plan(queue, 1, sources, rules, dest, root.clone(), targets).unwrap();
    let rows = plan.sources.iter().map(waiting).collect();
    let job = Job::new(new_id(), plan, rows, (0..1).collect());
    let future = br#"{"version":42,"future":"unrecognized"}"#;
    let manifest = tmp.path().join("pending_ops.json");
    std::fs::write(&manifest, future).unwrap();
    assert_eq!(
        journal.check_version().unwrap_err().code,
        "journalVersionUnsupported"
    );
    let budget = Budget::new();
    let (state, resume) = std::thread::scope(|scope| {
        scope.spawn(|| job.worker(&budget, &inputs, false));
        let (locked, _) = job
            .wake
            .wait_timeout_while(lock(&job.state), Duration::from_secs(5), |s| {
                s.state.state == "running"
            })
            .unwrap();
        let state = locked.state.clone();
        drop(locked);
        let resume = control(&job, &inputs, "resume");
        control(&job, &inputs, "cancel").unwrap();
        (state, resume)
    });
    assert_eq!(state.state, "blocked");
    assert_eq!(state.reason.as_deref(), Some("recoveryRequired"));
    assert_eq!(resume.unwrap_err().code, "recoveryRequired");
    assert_eq!(std::fs::read(manifest).unwrap(), future);
    assert!(!root.join("src.jpg").exists());
}

#[test]
fn windows_ui_language_ids_resolve_to_supported_dialog_languages() {
    for (language, locale) in [
        (0x0412, "ko"),
        (0x0411, "ja"),
        (0x0804, "zh-CN"),
        (0x0404, "zh-CN"),
        (0x0409, "en"),
        (0x040c, "en"),
    ] {
        assert_eq!(locale_for_language_id(language), locale);
    }
}

#[test]
fn recovery_block_survives_other_in_flight_failures() {
    for codes in [
        [
            "journalVersionUnsupported",
            "diskFull",
            "destinationUnavailable",
        ],
        [
            "diskFull",
            "journalVersionUnsupported",
            "destinationUnavailable",
        ],
        [
            "diskFull",
            "destinationUnavailable",
            "journalVersionUnsupported",
        ],
    ] {
        let mut current = state("running");
        for code in codes {
            record_block(&mut current, code.into());
        }
        assert_eq!(current.state, "blocked");
        assert_eq!(current.reason.as_deref(), Some("recoveryRequired"));
    }
}

/// A job over `count` copies of one queued image that was never started.
fn idle_job(dir: &std::path::Path, count: usize) -> (Inputs, Job) {
    let path = dir.join("only.png");
    RgbImage::new(4, 4).save(&path).unwrap();
    let inputs = Inputs::default();
    let queue_id = inputs.queue_id();
    inputs.import(&queue_id, vec![path], false).unwrap();
    let sources: Vec<_> = (0..count)
        .map(|_| inputs.all_sources()[0].clone())
        .collect();
    let rules: Rules = serde_json::from_value(json!({
        "resize":{"kind":"keep"},"preventUpscale":true,"filter":"lanczos3","format":"jpeg",
        "compression":{"kind":"quality","quality":80},"metadata":"strip",
        "backgroundRgb":[255,255,255],"guardGrowth":false
    }))
    .unwrap();
    let dest: Destination = serde_json::from_value(json!({
        "folderId":null,"folderPath":null,"pattern":"{name}","preserveTree":false,
        "collision":"number","replaceSource":false
    }))
    .unwrap();
    let root = inputs.output_dir(&queue_id, &dest).unwrap();
    let journal = output::Journal::open(dir).unwrap();
    let targets = Targets::new(root.clone(), dest.clone(), &sources, journal).unwrap();
    let rows = sources.iter().map(waiting).collect();
    let plan = Arc::new(Plan {
        queue_id,
        queue_revision: 0,
        sources,
        rules,
        dest,
        root,
        targets,
        row_errors: HashMap::new(),
        needs_approval: false,
        approval_paths: vec![],
    });
    (inputs, Job::new(new_id(), plan, rows, (0..count).collect()))
}

#[test]
fn canceling_a_large_job_is_one_queue_change_and_waits_for_work_in_progress() {
    let dir = tempdir().unwrap();
    let (inputs, job) = idle_job(dir.path(), 3000);
    let revision = |inputs: &Inputs| {
        inputs
            .list(
                &inputs.queue_id(),
                "",
                &serde_json::from_value(json!({"by":"order","dir":"asc"})).unwrap(),
                &serde_json::from_value(json!({"formats":[],"states":[]})).unwrap(),
                0,
                1,
            )
            .unwrap()
            .revision
    };
    let before = revision(&inputs);
    let working = job.take().unwrap();
    assert_eq!(control(&job, &inputs, "cancel").unwrap().state, "canceling");
    assert_eq!(revision(&inputs), before + 1);
    assert_eq!(inputs.all_sources()[0].item.outcome, "canceled");
    // A second request neither repeats the update nor ends the job early.
    assert_eq!(control(&job, &inputs, "cancel").unwrap().state, "canceling");
    assert!(job.take().is_none());
    {
        let mut s = lock(&job.state);
        let row = Row {
            outcome: "canceled".into(),
            ..s.rows[working].clone()
        };
        s.in_flight -= 1;
        s.set_row(working, row);
        job.settle(&mut s);
        assert_eq!(s.state.state, "canceled");
        assert_eq!((s.totals.total, s.totals.canceled), (3000, 3000));
    }
}

#[test]
fn a_canceled_commit_removes_its_staged_file_and_journal_record() {
    let dir = tempdir().unwrap();
    let (_, job) = idle_job(dir.path(), 1);
    let plan = &job.plan;
    let staged = plan
        .targets
        .stage(&plan.sources[0], "only.jpg", b"bytes")
        .unwrap();
    assert_eq!(plan.root.read_dir().unwrap().count(), 1);
    assert!(dir.path().join("pending_ops.json").exists());
    drop(staged);
    assert_eq!(plan.root.read_dir().unwrap().count(), 0);
    assert!(!dir.path().join("pending_ops.json").exists());
}

#[test]
fn writes_staged_together_commit_independently() {
    let dir = tempdir().unwrap();
    let (_, job) = idle_job(dir.path(), 1);
    let (targets, src) = (&job.plan.targets, &job.plan.sources[0]);
    // Staging holds neither the journal nor the final name.
    let first = targets.stage(src, "a.jpg", b"first").unwrap();
    let second = targets.stage(src, "a.jpg", b"second").unwrap();
    let path = targets.commit(src, second, b"second", false).unwrap();
    assert_eq!(std::fs::read(path.unwrap()).unwrap(), b"second");
    let path = targets
        .commit(src, first, b"first", false)
        .unwrap()
        .unwrap();
    assert!(path.ends_with("a_2.jpg"));
    assert_eq!(std::fs::read(path).unwrap(), b"first");
    assert_eq!(job.plan.root.read_dir().unwrap().count(), 2);
    assert!(!dir.path().join("pending_ops.json").exists());
}

#[test]
fn a_finished_job_drains_every_row_without_waiting_for_acknowledgements() {
    let dir = tempdir().unwrap();
    let (inputs, job) = idle_job(dir.path(), 1000);
    control(&job, &inputs, "cancel").unwrap();
    let busy = Arc::new(AtomicUsize::new(0));
    let active = Active::new(&busy);
    assert_eq!(busy.load(Ordering::Acquire), 1);
    let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let (sink, count) = (frames.clone(), busy.clone());
    let channel = Channel::new(move |body| {
        let tauri::ipc::InvokeResponseBody::Json(text) = body else {
            panic!("progress is JSON");
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if frame["state"] == "canceled" {
            assert_eq!(
                count.load(Ordering::Acquire),
                0,
                "idle before the last frame"
            );
        }
        lock(&sink).push(frame);
        Ok(())
    });
    let started = Instant::now();
    job.stream(channel, active, &Budget::new(), &inputs);
    // Eight frames used to take 8 x 80ms.
    assert!(started.elapsed() < Duration::from_millis(400));
    let frames = lock(&frames);
    assert_eq!(frames.len(), 8);
    let rows: usize = frames
        .iter()
        .map(|f| f["rows"].as_array().unwrap().len())
        .sum();
    assert_eq!(rows, 1000);
    let last = frames.last().unwrap();
    assert_eq!(last["needsRefresh"], false);
    assert_eq!(last["summary"]["canceled"], 1000);
}

#[test]
fn a_closed_window_cancels_the_job_and_releases_the_busy_state() {
    let dir = tempdir().unwrap();
    let (inputs, job) = idle_job(dir.path(), 10);
    let busy = Arc::new(AtomicUsize::new(0));
    let active = Active::new(&busy);
    let channel = Channel::new(|_| Err(tauri::Error::WebviewNotFound));
    job.stream(channel, active, &Budget::new(), &inputs);
    assert_eq!(busy.load(Ordering::Acquire), 0);
    assert_eq!(lock(&job.state).state.state, "canceled");
}

#[test]
fn a_canceled_reservation_is_released_without_waiting_for_the_next_poll() {
    let budget = Budget::with_probe(|| 100);
    let held = budget.try_reserve(100).unwrap();
    let cancel = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| {
            budget
                .reserve(50, || cancel.load(Ordering::Acquire))
                .map(drop)
                .unwrap_err()
                .code
        });
        std::thread::sleep(Duration::from_millis(10));
        cancel.store(true, Ordering::Release);
        budget.wake_waiters();
        assert_eq!(waiting.join().unwrap(), "canceled");
    });
    drop(held);
}

#[test]
fn incremental_totals_match_a_full_recount() {
    let mut totals = Summary::default();
    let row = |outcome: &str, output: Option<u64>| Row {
        outcome: outcome.into(),
        input_bytes: 100,
        output_bytes: output,
        ..Default::default()
    };
    let rows = [
        row("written", Some(40)),
        row("keptOriginal", Some(100)),
        row("skipped", None),
        row("failed", None),
        row("canceled", None),
        row("queued", None),
        row("working", None),
    ];
    for r in &rows {
        tally(&mut totals, r, true);
    }
    assert_eq!((totals.written, totals.kept_original), (1, 1));
    assert_eq!((totals.skipped, totals.failed, totals.canceled), (1, 1, 1));
    assert_eq!(
        (totals.output_bytes, totals.input_bytes_with_output),
        (140, 200)
    );
    let shown = summary(&totals, Duration::from_secs(2));
    assert_eq!((shown.elapsed_ms, shown.items_per_second), (2000, 2.0));
    for r in &rows {
        tally(&mut totals, r, false);
    }
    assert_eq!(totals, Summary::default());
}
