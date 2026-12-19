use image_batch_lib::{inputs::Inputs, storage::Storage};
use std::{
    fs,
    sync::{Arc, Barrier},
    thread,
};
use tempfile::tempdir;

#[test]
fn existing_v1_settings_without_locale_use_the_system_language() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let legacy = br#"{"v":1,"revision":7,"themeMode":"dark","colorPalette":"violet","defaultOutputFolder":null,"appShortcuts":{}}"#;
    fs::write(&path, legacy).unwrap();
    let settings = Storage::open(dir.path().into())
        .unwrap()
        .settings()
        .unwrap();
    assert_eq!(settings.locale, None);
    assert_eq!(settings.revision, 7);
    assert_eq!(settings.theme_mode, "dark");
    assert_eq!(fs::read(path).unwrap(), legacy);
}

#[test]
fn supported_locales_and_system_language_survive_restarts() {
    let dir = tempdir().unwrap();
    let inputs = Inputs::default();
    let store = Storage::open(dir.path().into()).unwrap();
    let mut settings = store.settings().unwrap();
    assert_eq!(settings.locale, None);
    for locale in [Some("ko"), Some("en"), Some("ja"), Some("zh-CN"), None] {
        let revision = settings.revision;
        settings.locale = locale.map(str::to_owned);
        let saved = store.save(settings, revision, &inputs).unwrap();
        settings = Storage::open(dir.path().into())
            .unwrap()
            .settings()
            .unwrap();
        assert_eq!(settings, saved);
        assert_eq!(settings.locale.as_deref(), locale);
    }
}

#[test]
fn unsupported_locales_leave_the_saved_language_and_revision_intact() {
    let dir = tempdir().unwrap();
    let inputs = Inputs::default();
    let store = Storage::open(dir.path().into()).unwrap();
    let mut settings = store.settings().unwrap();
    settings.locale = Some("ja".into());
    let saved = store.save(settings, 0, &inputs).unwrap();
    for locale in ["fr", "zh-cn", ""] {
        let mut invalid = saved.clone();
        invalid.locale = Some(locale.into());
        assert_eq!(
            store
                .save(invalid, saved.revision, &inputs)
                .unwrap_err()
                .code,
            "validation"
        );
    }
    assert_eq!(
        Storage::open(dir.path().into())
            .unwrap()
            .settings()
            .unwrap(),
        saved
    );
}

#[test]
fn factory_presets_and_restore_survive_restarts() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let initial = store.presets().unwrap();
    assert_eq!(initial.items.len(), 6);
    let defaults = serde_json::to_value(&initial.items).unwrap();
    for p in &initial.items {
        assert_eq!(p.draft.rules.metadata, "strip");
        assert!(p.draft.rules.prevent_upscale && p.draft.rules.guard_growth);
        assert_eq!(p.draft.pattern, "{name}_compressed");
    }
    assert_eq!(
        defaults[0]["rules"]["resize"],
        serde_json::json!({"kind":"longEdge","pixels":1200})
    );
    assert_eq!(
        defaults[2]["rules"]["compression"],
        serde_json::json!({"kind":"target","maxBytes":500_000,"allowShrink":false})
    );
    assert_eq!(defaults[5]["rules"]["format"], "source");

    let mut custom = initial.items[0].draft.clone();
    custom.name = "전용 규칙".into();
    custom.shortcut = None;
    let with_custom = store.create(custom, initial.revision).unwrap();
    let custom_before = serde_json::to_value(with_custom.items.last().unwrap()).unwrap();
    let id = &initial.items[0].id;
    let changed = store.delete(id, with_custom.revision).unwrap();
    assert_eq!(changed.deleted_builtin_ids, vec![id.clone()]);
    let reopened = Storage::open(dir.path().into()).unwrap();
    let saved = reopened.presets().unwrap();
    assert!(!saved.items.iter().any(|p| p.id == *id));
    assert_eq!(saved.deleted_builtin_ids, changed.deleted_builtin_ids);
    let mut draft = saved.items[0].draft.clone();
    draft.name = "다른 이름".into();
    let edited = reopened
        .update(&saved.items[0].id, draft, saved.revision)
        .unwrap();
    assert!(edited.items[0].modified);
    let restored = reopened.restore(edited.revision).unwrap();
    assert_eq!(
        serde_json::to_value(&restored.items[..6]).unwrap(),
        defaults
    );
    assert_eq!(
        serde_json::to_value(&restored.items[6]).unwrap(),
        custom_before
    );
    assert!(restored.deleted_builtin_ids.is_empty());
}

#[test]
fn invalid_edits_keep_the_previous_snapshot_and_revision() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let list = store.presets().unwrap();
    let mut draft = list.items[0].draft.clone();
    assert!(store.create(draft.clone(), list.revision).is_err());
    draft.name = "새 항목".into();
    assert!(store.create(draft.clone(), list.revision).is_err());
    draft.shortcut = None;
    draft.pattern = "../경로/{name}".into();
    assert!(store.create(draft.clone(), list.revision).is_err());
    draft.pattern = "{name}".into();
    draft.rules.resize =
        serde_json::from_value(serde_json::json!({"kind":"width","pixels":0})).unwrap();
    assert!(store.create(draft, list.revision).is_err());
    assert_eq!(store.presets().unwrap().revision, list.revision);

    let mut ids: Vec<_> = list.items.iter().map(|p| p.id.clone()).collect();
    ids.reverse();
    let reordered = store.reorder(&ids, list.revision).unwrap();
    assert_eq!(reordered.items[0].id, ids[0]);
    assert!(store.delete(&ids[0], list.revision).is_err());
    let deleted = store.delete(&ids[0], reordered.revision).unwrap();
    let reset = store.reset(&ids[0], deleted.revision).unwrap();
    assert!(reset.deleted_builtin_ids.is_empty());
    assert!(reset.items.iter().any(|p| p.id == ids[0] && !p.modified));
}

#[test]
fn damaged_documents_are_quarantined_and_recover_the_last_good_backup() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let list = store.presets().unwrap();
    let changed = store.delete(&list.items[0].id, list.revision).unwrap();
    store
        .delete(&changed.items[0].id, changed.revision)
        .unwrap();
    let settings = store.settings().unwrap();
    assert_eq!(
        (&settings.color_palette[..], &settings.theme_mode[..]),
        ("cobalt", "system")
    );
    let expected = settings.revision;
    let mut settings = store.save(settings, expected, &Inputs::default()).unwrap();
    settings.theme_mode = "dark".into();
    let expected = settings.revision;
    store.save(settings, expected, &Inputs::default()).unwrap();
    fs::write(dir.path().join("presets.json"), b"{broken").unwrap();
    fs::write(dir.path().join("settings.json"), b"[]").unwrap();

    let store = Storage::open(dir.path().into()).unwrap();
    assert_eq!(
        store.presets().unwrap().deleted_builtin_ids,
        changed.deleted_builtin_ids
    );
    assert_eq!(store.settings().unwrap().theme_mode, "system");
    let quarantined = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
        .count();
    assert_eq!(quarantined, 2);
}

#[test]
fn concurrent_editors_cannot_commit_the_same_revision_twice() {
    let dir = tempdir().unwrap();
    let path = dir.path().to_path_buf();
    let revision = Storage::open(path.clone())
        .unwrap()
        .presets()
        .unwrap()
        .revision;
    let barrier = Arc::new(Barrier::new(2));
    let edits: Vec<_> = ["P1", "P2"]
        .into_iter()
        .map(|id| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let store = Storage::open(path).unwrap();
                barrier.wait();
                store.delete(id, revision).is_ok()
            })
        })
        .collect();
    assert_eq!(
        edits
            .into_iter()
            .map(|h| h.join().unwrap())
            .filter(|ok| *ok)
            .count(),
        1
    );
    assert_eq!(
        Storage::open(path).unwrap().presets().unwrap().items.len(),
        5
    );
}

#[test]
fn resetting_one_or_all_presets_preserves_user_shortcuts_and_unique_names() {
    for restore_all in [false, true] {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path().into()).unwrap();
        let defaults = store.presets().unwrap();
        let factory = defaults.items[0].clone();
        let list = store.delete(&factory.id, defaults.revision).unwrap();
        let mut occupied = factory.draft.clone();
        occupied.name = format!("{} (2)", factory.draft.name);
        occupied.shortcut = None;
        let list = store.create(occupied, list.revision).unwrap();
        let list = store.create(factory.draft.clone(), list.revision).unwrap();
        let user_id = list.items.last().unwrap().id.clone();
        let restored = if restore_all {
            store.restore(list.revision)
        } else {
            store.reset(&factory.id, list.revision)
        }
        .unwrap();
        let builtin = restored.items.iter().find(|p| p.id == factory.id).unwrap();
        assert_eq!(builtin.draft.name, factory.draft.name);
        assert_eq!(builtin.draft.shortcut, None);
        assert!(!builtin.modified);
        let user = restored.items.iter().find(|p| p.id == user_id).unwrap();
        assert_eq!(user.draft.name, format!("{} (3)", factory.draft.name));
        assert_eq!(user.draft.shortcut, factory.draft.shortcut);
        assert_eq!(
            Storage::open(dir.path().into()).unwrap().presets().unwrap(),
            restored
        );
    }
}

#[test]
fn restoring_a_builtin_respects_current_app_shortcuts() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let list = store.delete("P2", 0).unwrap();
    let mut settings = store.settings().unwrap();
    settings.app_shortcuts.insert("open".into(), "alt+2".into());
    let saved = store.save(settings, 0, &Inputs::default()).unwrap();
    let restored = store.restore(list.revision).unwrap();
    let p2 = restored.items.iter().find(|p| p.id == "P2").unwrap();
    assert_eq!(p2.draft.shortcut, None);
    assert_eq!(store.settings().unwrap(), saved);
}

#[test]
fn future_settings_or_presets_protect_both_documents_and_backups() {
    for name in ["settings.json", "presets.json"] {
        let dir = tempdir().unwrap();
        let store = Storage::open(dir.path().into()).unwrap();
        let settings = store.settings().unwrap();
        let defaults = store.presets().unwrap();
        let inputs = Inputs::default();
        store.save(settings.clone(), 0, &inputs).unwrap();
        store.delete("P1", 0).unwrap();
        let future = br#"{"v":2,"futureField":"keep"}"#;
        fs::write(dir.path().join(name), future).unwrap();
        let paths = [
            "settings.json",
            "presets.json",
            "settings.json.bak",
            "presets.json.bak",
        ];
        let contents = || paths.map(|path| fs::read(dir.path().join(path)).unwrap());
        let original = contents();
        let reopened = Storage::open(dir.path().into()).unwrap();
        for reader in [&store, &reopened] {
            if name == "settings.json" {
                assert_eq!(reader.settings().unwrap(), settings);
                assert_eq!(reader.presets().unwrap().revision, 1);
            } else {
                assert_eq!(reader.presets().unwrap(), defaults);
                assert_eq!(reader.settings().unwrap().revision, 1);
            }
            let draft = defaults.items[0].draft.clone();
            for error in [
                reader.create(draft.clone(), 99).unwrap_err(),
                reader.update("P1", draft, 99).unwrap_err(),
                reader.delete("P1", 99).unwrap_err(),
                reader.reorder(&[], 99).unwrap_err(),
                reader.reset("P1", 99).unwrap_err(),
                reader.restore(99).unwrap_err(),
                reader.save(settings.clone(), 99, &inputs).unwrap_err(),
            ] {
                assert_eq!(error.code, "readOnlyStorage");
            }
        }
        assert_eq!(contents(), original);
    }
}

#[test]
fn is_read_only_reports_future_schema_documents() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    assert!(!store.is_read_only().unwrap());
    let settings = store.settings().unwrap();
    store.save(settings, 0, &Inputs::default()).unwrap();
    assert!(!store.is_read_only().unwrap());

    fs::write(dir.path().join("settings.json"), br#"{"v":2}"#).unwrap();
    assert!(store.is_read_only().unwrap());
    assert!(
        Storage::open(dir.path().into())
            .unwrap()
            .is_read_only()
            .unwrap()
    );

    let presets_dir = tempdir().unwrap();
    fs::write(presets_dir.path().join("presets.json"), br#"{"v":2}"#).unwrap();
    assert!(
        Storage::open(presets_dir.path().into())
            .unwrap()
            .is_read_only()
            .unwrap()
    );
}

#[test]
fn future_schema_suppresses_initialization_and_quarantine_of_sibling() {
    let dir = tempdir().unwrap();
    let presets = dir.path().join("presets.json");
    fs::write(dir.path().join("settings.json"), br#"{"v":12}"#).unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    assert_eq!(store.presets().unwrap().items.len(), 6);
    assert!(!presets.exists());
    fs::write(&presets, b"broken").unwrap();
    assert_eq!(store.presets().unwrap().items.len(), 6);
    assert_eq!(fs::read(&presets).unwrap(), b"broken");
}

#[test]
fn utf8_bom_is_accepted_in_documents_and_backups() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let mut settings = store.settings().unwrap();
    settings.color_palette = "violet".into();
    let expected_settings = store.save(settings, 0, &Inputs::default()).unwrap();
    let expected_presets = store.delete("P1", 0).unwrap();
    let write_bom = |name: &str| {
        let path = dir.path().join(name);
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(fs::read(&path).unwrap());
        fs::write(&path, &bytes).unwrap();
        fs::write(dir.path().join(format!("{name}.bak")), bytes).unwrap();
    };
    write_bom("settings.json");
    write_bom("presets.json");
    let reopened = Storage::open(dir.path().into()).unwrap();
    assert_eq!(reopened.settings().unwrap(), expected_settings);
    assert_eq!(reopened.presets().unwrap(), expected_presets);
    for name in ["settings.json", "presets.json"] {
        let path = dir.path().join(name);
        assert!(fs::read(&path).unwrap().starts_with(&[0xef, 0xbb, 0xbf]));
        fs::remove_file(path).unwrap();
    }
    assert_eq!(reopened.settings().unwrap(), expected_settings);
    assert_eq!(reopened.presets().unwrap(), expected_presets);
    assert!(fs::read_dir(dir.path()).unwrap().all(|e| {
        !e.unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt-")
    }));
}

#[test]
fn an_unapproved_directory_cannot_be_saved_as_a_default_output() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let prior = store.settings().unwrap();
    let mut next = prior.clone();
    next.default_output_folder = Some(dir.path().to_string_lossy().into_owned());
    let error = store.save(next, 0, &Inputs::default()).unwrap_err();
    assert_eq!(error.code, "destinationUnavailable");
    assert_eq!(store.settings().unwrap(), prior);
}

#[test]
fn a_backup_write_failure_does_not_publish_the_new_revision() {
    let dir = tempdir().unwrap();
    let store = Storage::open(dir.path().into()).unwrap();
    let initial = store.presets().unwrap();
    fs::create_dir(dir.path().join("presets.json.bak")).unwrap();
    assert!(
        store
            .delete(&initial.items[0].id, initial.revision)
            .is_err()
    );
    assert_eq!(store.presets().unwrap(), initial);
}
