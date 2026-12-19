pub mod inputs;
pub mod jobs;
pub mod model;
pub mod output;
pub mod pipeline;
pub mod preview;
pub mod storage;

use model::{Capabilities, Features};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

#[tauri::command]
async fn get_capabilities(app: tauri::AppHandle) -> model::AppResult<Capabilities> {
    tauri::async_runtime::spawn_blocking(move || capabilities(&app.state::<storage::Storage>()))
        .await
        .map_err(|_| inputs::error("storage"))?
}

fn capabilities(storage: &storage::Storage) -> model::AppResult<Capabilities> {
    let formats: Vec<String> = ["jpeg", "png", "webp"]
        .into_iter()
        .map(String::from)
        .collect();
    let mut modes = BTreeMap::new();
    for format in &formats {
        let mut options = match format.as_str() {
            "jpeg" => vec!["quality", "target"],
            "png" => vec!["lossless", "target"],
            _ => vec!["lossless", "target"],
        };
        if format == "webp" && cfg!(feature = "lossy-webp") {
            options.push("quality");
        }
        modes.insert(
            format.clone(),
            options.into_iter().map(String::from).collect(),
        );
    }
    Ok(Capabilities {
        read_formats: formats.clone(),
        write_formats: formats.clone(),
        modes_by_format: modes,
        metadata_by_format: formats
            .into_iter()
            .map(|f| (f, vec!["strip".into(), "copyright".into(), "keep".into()]))
            .collect(),
        features: Features {
            lossy_webp: cfg!(feature = "lossy-webp"),
            avif_output: false,
            fit_compare: true,
            pixel_compare: false,
            preset_crud: true,
            storage_read_only: storage.is_read_only()?,
        },
    })
}

fn crash_location(file: &str, line: u32) -> String {
    let filename = file.rsplit(['/', '\\']).next().unwrap_or("unknown");
    format!("{filename}:{line}")
}

fn startup_inputs(settings: &model::Settings) -> inputs::Inputs {
    let inputs = inputs::Inputs::default();
    if let Some(saved) = &settings.default_output_folder {
        // An unavailable saved folder must not prevent startup.
        let _ = inputs.register_folder(std::path::Path::new(saved));
    }
    inputs
}

fn crash_log(dir: PathBuf) {
    static WRITER: Mutex<()> = Mutex::new(());
    std::panic::set_hook(Box::new(move |info| {
        let Ok(_guard) = WRITER.try_lock() else {
            return;
        };
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let path = dir.join("crash.log");
        if fs::metadata(&path).is_ok_and(|m| m.len() > 256 * 1024 - 160) {
            let backup = dir.join("crash.previous.log");
            let _ = fs::remove_file(&backup);
            if fs::rename(&path, backup).is_err() {
                return;
            }
        }
        if let Ok(mut f) = OpenOptions::new().append(true).create(true).open(path) {
            let t = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let location = info
                .location()
                .map(|v| crash_location(v.file(), v.line()))
                .unwrap_or_else(|| "unknown:0".into());
            let _ = writeln!(
                f,
                "{t} image-batch {} panic at {location}",
                env!("CARGO_PKG_VERSION")
            );
        }
    }));
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            crash_log(dir.clone());
            let storage = storage::Storage::open(dir.clone())?;
            let inputs = startup_inputs(&storage.settings()?);
            app.manage(output::Journal::open(&dir)?);
            app.manage(storage);
            app.manage(inputs);
            app.manage(jobs::Jobs::new()?);
            app.manage(preview::Previews::new()?);
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("imgbatch", preview::serve)
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) && window.label() == "main" {
                let app = window.app_handle();
                app.state::<jobs::Jobs>()
                    .cancel_all(&app.state::<inputs::Inputs>());
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_capabilities,
            inputs::open_queue,
            inputs::pick_inputs,
            inputs::import_paths,
            inputs::list_inputs,
            inputs::list_input_ids,
            inputs::remove_inputs,
            inputs::clear_queue,
            inputs::pick_output,
            jobs::plan_batch,
            jobs::confirm_replace,
            jobs::start_batch,
            jobs::control_job,
            jobs::ack_progress,
            jobs::retry_failed,
            jobs::open_output_folder,
            preview::estimate_item,
            preview::estimate_items,
            preview::cancel_estimate,
            preview::get_preview,
            storage::list_presets,
            storage::create_preset,
            storage::update_preset,
            storage::delete_preset,
            storage::reorder_presets,
            storage::reset_builtin_preset,
            storage::restore_builtin_presets,
            storage::load_settings,
            storage::save_settings
        ])
        .run(tauri::generate_context!())
        .expect("failed to start KiloFit");
}

#[cfg(test)]
mod startup_tests {
    use super::*;

    #[test]
    fn crash_location_contains_only_the_source_filename_and_line() {
        assert_eq!(crash_location(r"C:\private\src\jobs.rs", 17), "jobs.rs:17");
        assert_eq!(crash_location("/private/src/jobs.rs", 9), "jobs.rs:9");
    }

    #[test]
    fn capabilities_report_storage_read_only_from_the_store() {
        let dir = tempfile::tempdir().unwrap();
        let storage = storage::Storage::open(dir.path().to_owned()).unwrap();
        fs::write(dir.path().join("pending_ops.json"), br#"{"version":42}"#).unwrap();
        assert!(
            output::Journal::open(dir.path())
                .unwrap()
                .is_version_unsupported()
        );
        let json = |s: &storage::Storage| serde_json::to_value(capabilities(s).unwrap()).unwrap();
        assert_eq!(json(&storage)["features"]["storageReadOnly"], false);
        fs::write(dir.path().join("settings.json"), br#"{"v":2}"#).unwrap();
        let caps = json(&storage);
        assert_eq!(caps["features"]["storageReadOnly"], true);
        assert_eq!(caps["features"]["presetCrud"], true);
    }

    #[test]
    fn startup_registers_only_the_saved_existing_output_folder() {
        let dir = tempfile::tempdir().unwrap();
        let selected = dir.path().join("selected");
        let other = dir.path().join("other");
        fs::create_dir(&selected).unwrap();
        fs::create_dir(&other).unwrap();
        let storage = storage::Storage::open(dir.path().to_owned()).unwrap();
        let mut settings = storage.settings().unwrap();
        settings.default_output_folder = Some(selected.to_string_lossy().into_owned());
        let inputs = startup_inputs(&settings);
        assert!(inputs.known_folder(&selected));
        assert!(!inputs.known_folder(&other));
        let id = inputs.register_folder(&selected).unwrap().folder_id;
        let mut dest: model::Destination = serde_json::from_value(serde_json::json!({
            "folderId": id, "pattern":"{name}", "preserveTree":false, "collision":"number", "replaceSource":false
        })).unwrap();
        assert_eq!(
            inputs.output_dir(&inputs.queue_id(), &dest).unwrap(),
            selected.canonicalize().unwrap()
        );
        dest.folder_id = None;
        dest.folder_path = Some(other.to_string_lossy().into_owned());
        assert_eq!(
            inputs
                .output_dir(&inputs.queue_id(), &dest)
                .unwrap_err()
                .code,
            "destinationUnavailable"
        );
        settings.default_output_folder =
            Some(dir.path().join("missing").to_string_lossy().into_owned());
        assert!(!startup_inputs(&settings).known_folder(&selected));
    }
}
