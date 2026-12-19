use image::{ImageFormat, RgbaImage};
use image_batch_lib::{
    inputs::{Inputs, Source},
    model::{Destination, QueueFilter, QueueSort},
    output::{self, Targets},
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

fn png(path: &Path) {
    RgbaImage::from_pixel(3, 2, image::Rgba([32, 64, 128, 160]))
        .save_with_format(path, ImageFormat::Png)
        .unwrap();
}
fn scan(paths: Vec<PathBuf>) -> (Inputs, Vec<Source>) {
    let inputs = Inputs::default();
    let r = inputs.import(&inputs.queue_id(), paths, true).unwrap();
    assert!(r.added > 0);
    let sources = inputs.all_sources();
    (inputs, sources)
}
fn destination(collision: &str) -> Destination {
    Destination {
        folder_id: None,
        folder_path: None,
        pattern: "{name}_{index:03}".into(),
        preserve_tree: false,
        collision: collision.into(),
        replace_source: false,
    }
}
#[test]
fn scan_uses_content_identity_and_pages_filtered_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let first = tmp.path().join("원본.png");
    png(&first);
    std::fs::create_dir(tmp.path().join("sub")).unwrap();
    png(&tmp.path().join("sub").join("원본.png"));
    std::fs::hard_link(&first, tmp.path().join("alias.png")).unwrap();
    std::fs::copy(&first, tmp.path().join("pretend.jpg")).unwrap();
    std::fs::write(tmp.path().join("other.bin"), b"other").unwrap();
    std::fs::create_dir(tmp.path().join("output")).unwrap();
    png(&tmp.path().join("output/prior.png"));
    let inputs = Inputs::default();
    let q = inputs.queue_id();
    let r = inputs.import(&q, vec![tmp.path().into()], true).unwrap();
    assert_eq!(r.added, 2);
    assert_eq!(r.report.duplicates, 1);
    assert_eq!(r.report.unsupported.len(), 2);
    let sort = QueueSort {
        by: "name".into(),
        dir: "asc".into(),
    };
    let filter = QueueFilter {
        states: vec!["queued".into()],
        formats: vec!["png".into()],
    };
    let page = inputs.list(&q, "", &sort, &filter, 0, 1).unwrap();
    assert_eq!(
        (
            page.total_count,
            page.matched_count,
            page.counts.wait,
            page.items.len()
        ),
        (2, 2, 2, 1)
    );
    assert_eq!(page.next_cursor.as_deref(), Some("1"));
    assert!(Path::new(page.default_output_path.as_ref().unwrap()).ends_with("output"));
    assert!(page.items[0].has_alpha);
}
#[test]
fn refuses_escaping_and_reserved_file_patterns() {
    for p in [
        "../bad",
        ".",
        "..",
        r"a\b",
        "file:stream",
        "con",
        "NUL.jpg",
        "com1",
        "aux ",
        "{bad}",
        "{index:0999}",
        "x?",
        "",
    ] {
        assert!(output::validate_pattern(p).is_err(), "{p}")
    }
    assert!(output::validate_pattern("{name}_{width}x{height}_{index:03}").is_ok());
}
#[test]
fn consecutive_dots_inside_source_name_survive_planning_and_saving() {
    let tmp = tempfile::tempdir().unwrap();
    let originals = ["trip..2024.jpg", "trip..jpg"].map(|name| tmp.path().join(name));
    for source in &originals {
        image::RgbImage::new(3, 2)
            .save_with_format(source, ImageFormat::Jpeg)
            .unwrap();
    }
    let (_, sources) = scan(originals.to_vec());
    assert_eq!(sources.len(), originals.len());
    let root = tmp.path().join("out");
    let mut t = Targets::new(
        root.clone(),
        destination("number"),
        &sources,
        output::Journal::open(tmp.path()).unwrap(),
    )
    .unwrap();
    for source in &sources {
        let filename = output::name("{name}", source, 3, 2, 1, "jpeg").unwrap();
        assert_eq!(source.path.file_name().unwrap().to_str().unwrap(), filename);
        assert!(!t.inspect(source, &filename).unwrap());
        t.write(source, &filename, b"converted", false).unwrap();
        assert_eq!(std::fs::read(root.join(filename)).unwrap(), b"converted");
    }
}
#[test]
fn concurrent_numbering_never_clobbers_an_existing_file() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("원본.png");
    png(&path);
    let (_, files) = scan(vec![path]);
    let root = temp.path().join("saved");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("out.png"), b"protected").unwrap();
    let d = destination("number");
    assert_eq!(
        output::name(&d.pattern, &files[0], 3, 2, 1, "png").unwrap(),
        "원본_001.png"
    );
    let targets = Arc::new(
        Targets::new(
            root.clone(),
            d,
            &files,
            output::Journal::open(temp.path()).unwrap(),
        )
        .unwrap(),
    );
    std::thread::scope(|s| {
        for i in 0..4 {
            let t = Arc::clone(&targets);
            let src = &files[0];
            s.spawn(move || {
                t.write(src, "out.png", &[i], false).unwrap().unwrap();
            });
        }
    });
    assert_eq!(std::fs::read(root.join("out.png")).unwrap(), b"protected");
    let mut got = (2..=5)
        .map(|i| std::fs::read(root.join(format!("out_{i}.png"))).unwrap()[0])
        .collect::<Vec<_>>();
    got.sort();
    assert_eq!(got, vec![0, 1, 2, 3]);
}
#[test]
fn overwrites_are_bound_to_plan_and_protect_other_input_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let a = temp.path().join("a.png");
    let b = temp.path().join("b.png");
    png(&a);
    png(&b);
    let (_, sources) = scan(vec![a, b.clone()]);
    let out = temp.path().join("saved");
    std::fs::create_dir(&out).unwrap();
    let target = out.join("out.png");
    std::fs::write(&target, b"before").unwrap();
    std::fs::hard_link(b, out.join("alias.png")).unwrap();
    let mut t = Targets::new(
        out,
        destination("overwrite"),
        &sources,
        output::Journal::open(temp.path()).unwrap(),
    )
    .unwrap();
    assert!(t.inspect(&sources[0], "alias.png").is_err());
    assert!(t.inspect(&sources[0], "out.png").unwrap());
    assert!(t.write(&sources[0], "out.png", b"new", false).is_err());
    std::fs::write(&target, b"externally changed").unwrap();
    assert!(t.write(&sources[0], "out.png", b"new", true).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"externally changed");
    t.inspect(&sources[0], "out.png").unwrap();
    t.write(&sources[0], "out.png", b"updated", true).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"updated");
}
#[test]
fn replacing_a_source_requires_both_its_original_format_and_approval() {
    let temp = tempfile::tempdir().unwrap();
    let a = temp.path().join("a.png");
    png(&a);
    let (_, sources) = scan(vec![a.clone()]);
    let mut d = destination("number");
    d.replace_source = true;
    let mut t = Targets::new(
        temp.path().into(),
        d,
        &sources,
        output::Journal::open(temp.path()).unwrap(),
    )
    .unwrap();
    assert!(t.path(&sources[0], "out.jpg").is_err());
    assert!(t.inspect(&sources[0], "out.png").unwrap());
    assert!(t.write(&sources[0], "out.png", b"new", false).is_err());
    let out = t
        .write(&sources[0], "out.png", b"new", true)
        .unwrap()
        .unwrap();
    assert_eq!(out, a.canonicalize().unwrap());
    assert_eq!(std::fs::read(a).unwrap(), b"new");
}

#[test]
fn journal_cleans_path_backed_backup_and_candidate_on_reopen() {
    use serde_json::json;
    use std::fs;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let id = uuid::Uuid::new_v4();
    let backup = root.join(format!(".image-batch-{id}.bak"));
    let temp = root.join(format!(".image-batch-{id}.tmp"));
    fs::write(&backup, b"original").unwrap();
    fs::write(&temp, b"candidate").unwrap();
    let signature = |p: &Path, fingerprint: &str| {
        let metadata = fs::metadata(p).unwrap();
        json!({"id": null, "len":metadata.len(), "modified": metadata.modified().unwrap(), "fingerprint":fingerprint})
    };
    let record = json!({
        "id": id.to_string(), "directory": root, "directory_id": null,
        "candidate": {"id":null, "created":fs::metadata(&temp).unwrap().created().ok()},
        "replacement": {"name":"photo.png", "before":signature(&backup, "fnv1a128:46700cfa2d659b1bdd7f68c3795b5a32"),
                        "after":signature(&temp, "fnv1a128:19d6051c4a0626a460132390df0e989a"), "restored":null}
    });
    let manifest = root.join("pending_ops.json");
    fs::write(
        &manifest,
        json!({"version":1, "operations":[record]}).to_string(),
    )
    .unwrap();
    output::Journal::open(&root).unwrap();
    assert_eq!(fs::read(root.join("photo.png")).unwrap(), b"original");
    assert!(!backup.exists());
    assert!(!temp.exists());
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
    assert_eq!(saved["operations"], json!([]));
}

#[test]
fn weak_journal_preserves_backup_when_content_changed_or_fingerprint_is_missing() {
    use serde_json::json;
    use std::fs;

    for scenario in ["changed target", "changed backup", "legacy signatures"] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let id = uuid::Uuid::new_v4();
        let backup = root.join(format!(".image-batch-{id}.bak"));
        let target = root.join("photo.png");
        fs::write(&backup, b"original").unwrap();
        fs::write(&target, b"candidate").unwrap();
        let signature = |path: &Path, digest: &str| {
            let meta = fs::metadata(path).unwrap();
            let mut value =
                json!({"id":null, "len":meta.len(), "modified":meta.modified().unwrap()});
            if scenario != "legacy signatures" {
                value["fingerprint"] = json!(digest);
            }
            value
        };
        let record = json!({
            "id":id.to_string(), "directory":root, "directory_id":null, "candidate":null,
            "replacement":{"name":"photo.png", "restored":null,
                "before":signature(&backup, "fnv1a128:46700cfa2d659b1bdd7f68c3795b5a32"),
                "after":signature(&target, "fnv1a128:19d6051c4a0626a460132390df0e989a")}
        });
        let manifest = root.join("pending_ops.json");
        fs::write(
            &manifest,
            json!({"version":1, "operations":[record]}).to_string(),
        )
        .unwrap();
        for (name, path, data) in [
            ("changed target", &target, b"foreign!!".as_slice()),
            ("changed backup", &backup, b"foreign!".as_slice()),
        ] {
            if scenario == name {
                let previous = fs::metadata(path).unwrap();
                fs::write(path, data).unwrap();
                fs::File::options()
                    .write(true)
                    .open(path)
                    .unwrap()
                    .set_modified(previous.modified().unwrap())
                    .unwrap();
                assert_eq!(fs::metadata(path).unwrap().len(), previous.len());
                assert_eq!(
                    fs::metadata(path).unwrap().modified().unwrap(),
                    previous.modified().unwrap()
                );
            }
        }
        let backup_contents = fs::read(&backup).unwrap();
        let target_contents = fs::read(&target).unwrap();
        let journal = output::Journal::open(&root).unwrap();
        assert_eq!(fs::read(&backup).unwrap(), backup_contents, "{scenario}");
        assert_eq!(fs::read(&target).unwrap(), target_contents, "{scenario}");
        let input = root.join("input.png");
        png(&input);
        let (_, sources) = scan(vec![input]);
        let mut targets =
            Targets::new(root.clone(), destination("overwrite"), &sources, journal).unwrap();
        assert!(targets.inspect(&sources[0], "photo.png").unwrap());
        assert_eq!(
            targets
                .write(&sources[0], "photo.png", b"retry", true)
                .unwrap_err()
                .code,
            "recoveryRequired"
        );
        assert!(
            targets
                .write(&sources[0], "unrelated.png", b"new", false)
                .unwrap()
                .is_some()
        );
        assert_eq!(fs::read(&backup).unwrap(), backup_contents);
        assert_eq!(fs::read(&target).unwrap(), target_contents);
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
        assert_eq!(
            saved["operations"].as_array().unwrap().len(),
            1,
            "{scenario}"
        );
    }
}

#[cfg(windows)]
#[test]
fn journal_preserves_ambiguous_partial_file_even_if_creation_time_matches() {
    use serde_json::json;
    use std::{fs, io::Write};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let id = uuid::Uuid::new_v4();
    let path = root.join(format!(".image-batch-{id}.tmp"));
    let mut file = fs::File::create_new(&path).unwrap();
    let initial = file.metadata().unwrap();
    let record = json!({
        "id": id.to_string(), "directory": root, "directory_id":null, "replacement":null,
        "candidate":{"id":null, "created":initial.created().unwrap(),
                     "signature":{"id":null, "len":0, "modified":initial.modified().unwrap()}}
    });
    let manifest = root.join("pending_ops.json");
    fs::write(
        &manifest,
        json!({"version":1, "operations":[record]}).to_string(),
    )
    .unwrap();
    file.write_all(b"partial write").unwrap();
    drop(file);
    output::Journal::open(&root).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"partial write");
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
    assert_eq!(saved["operations"].as_array().unwrap().len(), 1);
}

#[cfg(windows)]
#[test]
fn create_then_replace_leaves_no_staging_files_on_the_output_volume() {
    let parent = std::env::var_os("KILOFIT_TEST_OUTPUT_VOLUME")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(parent).unwrap();
    let input = dir.path().join("source.png");
    png(&input);
    let (_, sources) = scan(vec![input]);
    let root = dir.path().join("output");
    let journal = output::Journal::open(dir.path()).unwrap();
    let mut targets = Targets::new(
        root.clone(),
        destination("overwrite"),
        &sources,
        journal.clone(),
    )
    .unwrap();
    let src = &sources[0];
    assert!(!targets.inspect(src, "new.png").unwrap());
    targets.write(src, "new.png", b"first", false).unwrap();
    let mut next = Targets::new(root.clone(), destination("overwrite"), &sources, journal).unwrap();
    assert!(next.inspect(src, "new.png").unwrap());
    next.write(src, "new.png", b"second", true).unwrap();
    assert_eq!(std::fs::read(root.join("new.png")).unwrap(), b"second");
    assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("pending_ops.json")).unwrap())
            .unwrap();
    assert_eq!(state["operations"], serde_json::json!([]));
}

#[cfg(windows)]
#[test]
fn inspected_and_written_names_treat_windows_case_variants_as_one_target() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("source.png");
    png(&input);
    let (_, sources) = scan(vec![input]);
    let root = dir.path().join("output");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("Photo.png"), b"before").unwrap();
    let mut targets = Targets::new(
        root.clone(),
        destination("overwrite"),
        &sources,
        output::Journal::open(dir.path()).unwrap(),
    )
    .unwrap();
    let src = &sources[0];
    assert!(targets.inspect(src, "Photo.png").unwrap());
    targets.write(src, "photo.png", b"after", true).unwrap();
    assert_eq!(
        targets
            .write(src, "PHOTO.png", b"unwanted", true)
            .unwrap_err()
            .code,
        "outputConflict"
    );
    assert_eq!(std::fs::read(root.join("Photo.png")).unwrap(), b"after");
}

#[test]
fn default_folder_and_directory_name_collision_work_on_the_native_volume() {
    let tmp = tempfile::tempdir().unwrap();
    let p = tmp.path().join("one.png");
    png(&p);
    let (inputs, sources) = scan(vec![p]);
    let q = inputs.queue_id();
    let page = inputs
        .list(
            &q,
            "",
            &QueueSort {
                by: "order".into(),
                dir: "asc".into(),
            },
            &QueueFilter::default(),
            0,
            100,
        )
        .unwrap();
    let mut d = destination("number");
    d.folder_path = page.default_output_path;
    let folder = inputs.output_dir(&q, &d).unwrap();
    std::fs::create_dir_all(folder.join("used.png")).unwrap();
    let targets = Targets::new(
        folder.clone(),
        d,
        &sources,
        output::Journal::open(tmp.path()).unwrap(),
    )
    .unwrap();
    let written = targets
        .write(&sources[0], "used.png", b"payload", false)
        .unwrap()
        .unwrap();
    assert_eq!(written.file_name().unwrap(), "used_2.png");
    assert!(inputs.known_folder(&folder));
    assert!(!inputs.known_folder(tmp.path()));
}

#[test]
fn source_replacement_refreshes_queue_identity_dimensions_and_thumbnail() {
    use image_batch_lib::model::Row;
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a.png");
    png(&a);
    let (inputs, sources) = scan(vec![a.clone()]);
    let source = &sources[0];
    let original_id = source.item.id.clone();
    let mut d = destination("overwrite");
    d.replace_source = true;
    let mut t = Targets::new(
        tmp.path().into(),
        d,
        &sources,
        output::Journal::open(tmp.path()).unwrap(),
    )
    .unwrap();
    t.inspect(source, "a.png").unwrap();
    let fixture = tmp.path().join("fixture.png");
    RgbaImage::from_pixel(8, 6, image::Rgba([2, 4, 6, 255]))
        .save_with_format(&fixture, ImageFormat::Png)
        .unwrap();
    let bytes = std::fs::read(fixture).unwrap();
    let out = t.write(source, "a.png", &bytes, true).unwrap().unwrap();
    let row = Row {
        id: original_id.clone(),
        outcome: "written".into(),
        output_bytes: Some(bytes.len() as u64),
        output_path: Some(out.display().to_string()),
        width: Some(8),
        height: Some(6),
        ..Default::default()
    };
    inputs.apply(&inputs.queue_id(), &row, "png");
    let refreshed = inputs.by_id(&original_id).unwrap();
    refreshed.verify().unwrap();
    assert_eq!((refreshed.item.width, refreshed.item.height), (8, 6));
    assert!(refreshed.item.thumb.unwrap().url.contains("?rev="));
    assert_eq!(
        inputs
            .import(&inputs.queue_id(), vec![a.clone()], false)
            .unwrap()
            .report
            .duplicates,
        1
    );
    png(&a);
    inputs.import(&inputs.queue_id(), vec![a], false).unwrap();
    assert_eq!(inputs.all_sources().len(), 1);
    assert_eq!(inputs.by_id(&original_id).unwrap().item.width, 3);
}
