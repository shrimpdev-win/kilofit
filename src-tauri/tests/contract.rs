use image_batch_lib::model::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const TS: &str = include_str!("../../src/lib/types.ts");
fn definition(name: &str) -> &'static str {
    TS.split_once(&format!("export type {name} ="))
        .unwrap_or_else(|| panic!("missing TypeScript type {name}"))
        .1
        .split("export ")
        .next()
        .unwrap()
        .trim()
}

// Read top-level members only. Nested object members have their own wire contract.
fn object_fields(definition: &str) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let mut depth = 0;
    let mut member = String::new();
    for line in definition.lines() {
        for c in line.split("//").next().unwrap().chars() {
            match c {
                '{' => depth += 1,
                '}' if depth == 1 => {
                    if let Some((name, _)) = member.split_once(':') {
                        keys.insert(name.trim().trim_end_matches('?').to_owned());
                    }
                    return keys;
                }
                '}' => depth -= 1,
                ';' if depth == 1 => {
                    let (name, _) = member.split_once(':').expect("TypeScript property");
                    keys.insert(name.trim().trim_end_matches('?').to_owned());
                    member.clear();
                }
                _ if depth == 1 => member.push(c),
                _ => {}
            }
        }
    }
    panic!("unterminated TypeScript object")
}

fn fields(name: &str) -> BTreeSet<String> {
    let def = definition(name);
    if name == "JobState" {
        let mut variants = def
            .split("| {")
            .skip(1)
            .map(|v| object_fields(&format!("{{{v}")));
        let first = variants.next().expect("JobState variants");
        for keys in variants {
            assert_eq!(keys, first, "JobState discriminated union");
        }
        return first;
    }
    let mut keys = object_fields(def);
    if let Some((base, _)) = def.split_once('{').unwrap().0.split_once('&') {
        keys.extend(fields(base.trim()));
    }
    keys
}
fn actual(value: impl Serialize) -> BTreeSet<String> {
    serde_json::to_value(value)
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect()
}
#[test]
fn serialized_rows_and_queue_dtos_match_the_frozen_frontend_keys() {
    for (name, keys) in [
        ("QueueItem", actual(QueueItem::default())),
        ("Row", actual(Row::default())),
        ("Summary", actual(Summary::default())),
        ("Estimate", actual(Estimate::default())),
        ("ScanReport", actual(ScanReport::default())),
        ("QueueCounts", actual(QueueCounts::default())),
        ("ImageRef", actual(ImageRef::default())),
        ("ApiError", actual(ApiError::new("test", "test"))),
    ] {
        assert_eq!(keys, fields(name), "{name}");
    }
    assert_eq!(actual(Frame::default()), fields("Frame"));
}
#[test]
fn capability_features_serialize_the_frontend_keys_including_storage_read_only() {
    let features = Features {
        lossy_webp: false,
        avif_output: false,
        fit_compare: true,
        pixel_compare: false,
        preset_crud: true,
        storage_read_only: true,
    };
    assert_eq!(
        serde_json::to_value(&features).unwrap(),
        json!({
            "lossyWebp": false,
            "avifOutput": false,
            "fitCompare": true,
            "pixelCompare": false,
            "presetCrud": true,
            "storageReadOnly": true
        })
    );
    let caps = Capabilities {
        read_formats: vec!["png".into()],
        write_formats: vec!["png".into()],
        modes_by_format: Default::default(),
        metadata_by_format: Default::default(),
        features,
    };
    assert_eq!(actual(&caps), fields("Capabilities"));
    let feature_type = definition("Capabilities")
        .split_once("features:")
        .unwrap()
        .1;
    assert_eq!(actual(&caps.features), object_fields(feature_type));
    let value = serde_json::to_value(&caps).unwrap();
    assert_eq!(value["features"]["storageReadOnly"], Value::Bool(true));
    let parsed: Capabilities = serde_json::from_value(value).unwrap();
    assert!(parsed.features.storage_read_only);
}
#[test]
fn workflow_and_storage_dtos_match_the_frontend_keys() {
    let dir = tempfile::tempdir().unwrap();
    let storage = image_batch_lib::storage::Storage::open(dir.path().to_owned()).unwrap();
    let presets = storage.presets().unwrap();
    let preset = &presets.items[0];
    let inputs = image_batch_lib::inputs::Inputs::default();
    let queue = inputs.queue_id();
    let filter = QueueFilter::default();
    let sort = QueueSort {
        by: "order".into(),
        dir: "asc".into(),
    };
    let page = inputs.list(&queue, "", &sort, &filter, 0, 20).unwrap();
    let report = inputs.import(&queue, vec![], false).unwrap();

    for (name, keys) in [
        ("PresetDraft", actual(&preset.draft)),
        ("Preset", actual(preset)),
        ("PresetList", actual(&presets)),
        ("Settings", actual(storage.settings().unwrap())),
        ("Rules", actual(&preset.draft.rules)),
        ("QueueFilter", actual(filter)),
        ("QueueSort", actual(sort)),
        ("QueuePage", actual(page)),
        ("ScanResult", actual(report)),
        (
            "ScanIssue",
            actual(ScanIssue {
                display_name: "file".into(),
                code: "invalidImage".into(),
            }),
        ),
        (
            "OutputFolderRef",
            actual(OutputFolderRef {
                folder_id: "folder".into(),
                display_path: "output".into(),
            }),
        ),
        ("JobState", actual(JobState::default())),
        (
            "Destination",
            actual(Destination {
                folder_id: None,
                folder_path: None,
                pattern: "{name}".into(),
                preserve_tree: true,
                collision: "number".into(),
                replace_source: false,
            }),
        ),
        (
            "PreviewResult",
            actual(PreviewResult {
                rev: 1,
                before: ImageRef::default(),
                after: ImageRef::default(),
                estimate: Estimate::default(),
                is_final: false,
            }),
        ),
        (
            "BatchPlan",
            actual(BatchPlan {
                plan_id: "plan".into(),
                target_count: 1,
                output_folder_display: String::new(),
                conflicts: vec![],
                warnings: vec![],
                examples: vec![],
                requires_replace_approval: false,
                requires_overwrite_confirm: false,
            }),
        ),
    ] {
        assert_eq!(keys, fields(name), "{name}");
    }

    let estimate = EstimateFrame {
        estimate_id: "estimate".into(),
        queue_id: queue,
        rev: 0,
        seq: 1,
        rows: vec![],
        estimated_count: 0,
        total_selected: 1,
        sampled_input_bytes: 0,
        sampled_output_bytes: None,
        status: "running".into(),
    };
    // The channel wrapper adds optional per-item errors to the serialized base frame.
    let mut frame_fields = fields("EstimateFrame");
    assert!(definition("EstimateFrame").contains("errors?:"));
    assert!(frame_fields.remove("errors"));
    assert_eq!(actual(estimate), frame_fields);
}

#[test]
fn resize_compression_and_flattened_presets_roundtrip_js_values() {
    for resize in [
        json!({"kind":"keep"}),
        json!({"kind":"longEdge","pixels":1200}),
        json!({"kind":"crop","width":3,"height":5}),
        json!({"kind":"percent","value":5.5}),
    ] {
        let parsed: Resize = serde_json::from_value(resize.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), resize);
    }
    for compression in [
        json!({"kind":"target","maxBytes":500000,"allowShrink":false}),
        json!({"kind":"quality","quality":82}),
        json!({"kind":"quality","quality":82,"qualityByFormat":{"webp":80}}),
        json!({"kind":"lossless"}),
    ] {
        let parsed: Compression = serde_json::from_value(compression.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), compression);
    }
    let preset = json!({"id":"P1","builtinId":"P1","modified":false,"name":"test","colorTag":"#2563EB","description":"","shortcut":null,"pattern":"{name}_compressed",
        "rules":{"resize":{"kind":"keep"},"compression":{"kind":"lossless"},"preventUpscale":true,"filter":"bilinear","format":"png","metadata":"strip","backgroundRgb":[255,255,255],"guardGrowth":true}});
    let typed: Preset = serde_json::from_value(preset.clone()).unwrap();
    assert_eq!(serde_json::to_value(typed).unwrap(), preset);
    let e = serde_json::to_value(ApiError::new("failure", "테스트")).unwrap();
    assert_eq!(e["itemId"], Value::Null);
}
