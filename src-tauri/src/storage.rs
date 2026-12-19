use crate::inputs::Inputs;
use crate::model::{
    ApiError, Compression, Preset, PresetDraft, PresetList, Resize, Rules, Settings,
};
use crate::output::validate_pattern;
use serde::{Serialize, de::DeserializeOwned};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};
use tauri::State;
use tempfile::NamedTempFile;
use uuid::Uuid;

type Result<T> = std::result::Result<T, ApiError>;

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::new("validation", message)
}

fn storage_error(error: impl std::fmt::Display) -> ApiError {
    ApiError::new(
        "storage",
        format!("로컬 설정을 읽거나 저장할 수 없습니다. {error}"),
    )
}

fn revision(current: u64, expected: u64) -> Result<u64> {
    if current != expected {
        return Err(ApiError::new(
            "revisionConflict",
            "다른 창에서 변경했습니다. 새로 읽어 주세요.",
        ));
    }
    current
        .checked_add(1)
        .ok_or_else(|| invalid("저장 revision 한도를 초과했습니다."))
}

fn quality(value: u8) -> Compression {
    Compression::Quality {
        quality: value,
        quality_by_format: None,
    }
}

fn builtins() -> Vec<Preset> {
    // Keep stable IDs independent of titles, ordering and locale.
    let specs = [
        (
            "웹·블로그 최적화",
            "긴 변 1200px · WebP 82",
            "#2563EB",
            Resize::LongEdge { pixels: 1200 },
            "webp",
            quality(82),
        ),
        (
            "스마트스토어 상세",
            "가로 860px · JPEG 85",
            "#0F766E",
            Resize::Width { pixels: 860 },
            "jpeg",
            quality(85),
        ),
        (
            "이메일·제출용",
            "긴 변 1600px · 500 KB 이하",
            "#B45309",
            Resize::LongEdge { pixels: 1600 },
            "jpeg",
            Compression::Target {
                max_bytes: 500_000,
                allow_shrink: false,
            },
        ),
        (
            "SNS 정방형",
            "1080×1080 · 중앙 크롭",
            "#7C3AED",
            Resize::Crop {
                width: 1080,
                height: 1080,
            },
            "jpeg",
            quality(85),
        ),
        (
            "SNS 세로형",
            "1080×1350 · 4:5",
            "#BE185D",
            Resize::Crop {
                width: 1080,
                height: 1350,
            },
            "jpeg",
            quality(85),
        ),
        (
            "용량만 가볍게",
            "해상도·포맷 유지",
            "#475569",
            Resize::Keep,
            "source",
            quality(82),
        ),
    ];
    specs
        .into_iter()
        .enumerate()
        .map(
            |(idx, (name, description, color, resize, format, compression))| {
                let id = format!("P{}", idx + 1);
                Preset {
                    builtin_id: Some(id.clone()),
                    id,
                    modified: false,
                    draft: PresetDraft {
                        name: name.into(),
                        description: description.into(),
                        color_tag: color.into(),
                        shortcut: Some(format!("Alt+{}", idx + 1)),
                        pattern: "{name}_compressed".into(),
                        rules: Rules {
                            resize,
                            compression,
                            format: format.into(),
                            prevent_upscale: true,
                            guard_growth: true,
                            filter: "lanczos3".into(),
                            metadata: "strip".into(),
                            background_rgb: [255; 3],
                        },
                    },
                }
            },
        )
        .collect()
}

pub fn validate_rules(r: &Rules) -> Result<()> {
    let size_ok = match &r.resize {
        Resize::Keep => true,
        Resize::LongEdge { pixels } | Resize::Width { pixels } | Resize::Height { pixels } => {
            *pixels > 0
        }
        Resize::Percent { value } => value.is_finite() && *value > 0.0,
        Resize::Fit { width, height }
        | Resize::Crop { width, height }
        | Resize::Pad { width, height } => *width > 0 && *height > 0,
    };
    if !size_ok {
        return Err(invalid("치수·배율은 0보다 커야 합니다."));
    }
    if !matches!(r.filter.as_str(), "lanczos3" | "catmullRom" | "bilinear")
        || !matches!(r.metadata.as_str(), "strip" | "copyright" | "keep")
        || !matches!(r.format.as_str(), "source" | "jpeg" | "png" | "webp")
    {
        return Err(invalid("지원하지 않는 필터·포맷·메타데이터 정책입니다."));
    }
    match &r.compression {
        Compression::Quality {
            quality,
            quality_by_format,
        } if r.format == "png"
            || !(1..=100).contains(quality)
            || quality_by_format.as_ref().is_some_and(|map| {
                map.iter().any(|(k, v)| {
                    !matches!(k.as_str(), "jpeg" | "webp" | "avif" | "png")
                        || !(1..=100).contains(v)
                })
            }) =>
        {
            return Err(invalid("손실 포맷의 품질은 1~100의 정수여야 합니다."));
        }
        Compression::Target { max_bytes: 0, .. } => {
            return Err(invalid("목표 용량은 0보다 커야 합니다."));
        }
        Compression::Lossless if r.format == "jpeg" => {
            return Err(invalid("JPEG는 무손실 인코딩을 지원하지 않습니다."));
        }
        _ => {}
    }
    Ok(())
}

fn validate_list(list: &PresetList) -> Result<()> {
    if list.v != 1 {
        return Err(invalid("프리셋 파일 버전이 올바르지 않습니다."));
    }
    let mut names = HashSet::new();
    let mut keys = HashSet::new();
    let mut ids = HashSet::new();
    let defaults: HashSet<_> = builtins().into_iter().map(|p| p.id).collect();
    let mut accounted = HashSet::new();
    for p in &list.items {
        if p.id.is_empty() || !ids.insert(&p.id) {
            return Err(invalid("중복되거나 빈 프리셋 ID입니다."));
        }
        if let Some(b) = &p.builtin_id {
            if b != &p.id || !defaults.contains(b) || !accounted.insert(b.clone()) {
                return Err(invalid("내장 프리셋 ID가 잘못되었습니다."));
            }
        } else if defaults.contains(&p.id) {
            return Err(invalid("내장 프리셋 ID는 예약되어 있습니다."));
        }
        let d = &p.draft;
        let name = d.name.trim();
        if name.is_empty() || !names.insert(name.to_lowercase()) {
            return Err(invalid("프리셋 이름이 비어 있거나 중복됩니다."));
        }
        if let Some(key) = &d.shortcut {
            let normalized = key.to_ascii_lowercase();
            if !matches!(normalized.as_bytes(), [b'a', b'l', b't', b'+', b'1'..=b'9'])
                || !keys.insert(normalized)
            {
                return Err(invalid(
                    "프리셋 단축키는 겹치지 않는 Alt+1~9를 지정해 주세요.",
                ));
            }
        }
        validate_rules(&d.rules)?;
        validate_pattern(&d.pattern)?;
    }
    for id in &list.deleted_builtin_ids {
        if !defaults.contains(id) || !accounted.insert(id.clone()) {
            return Err(invalid("삭제한 내장 프리셋 기록이 잘못되었습니다."));
        }
    }
    if accounted != defaults {
        return Err(invalid("누락된 내장 프리셋 기록이 있습니다."));
    }
    Ok(())
}

fn validate_settings(settings: &Settings) -> Result<()> {
    if settings.v != 1 {
        return Err(invalid("설정 파일 버전이 올바르지 않습니다."));
    }
    if !matches!(settings.theme_mode.as_str(), "system" | "light" | "dark")
        || !matches!(
            settings.color_palette.as_str(),
            "cobalt" | "terracotta" | "emerald" | "violet" | "obsidian"
        )
    {
        return Err(invalid("지원하지 않는 테마 또는 팔레트입니다."));
    }
    if !matches!(
        settings.locale.as_deref(),
        None | Some("ko" | "en" | "ja" | "zh-CN")
    ) {
        return Err(invalid("지원하지 않는 언어입니다."));
    }
    let mut keys = HashSet::new();
    for (name, key) in &settings.app_shortcuts {
        if name.trim().is_empty()
            || (!key.trim().is_empty() && !keys.insert(key.trim().to_ascii_lowercase()))
        {
            return Err(invalid(
                "앱 단축키가 중복되었거나 명령 이름이 비어 있습니다.",
            ));
        }
    }
    Ok(())
}

fn validate_shortcuts(presets: &PresetList, settings: &Settings) -> Result<()> {
    let keys: HashSet<_> = settings
        .app_shortcuts
        .values()
        .map(|k| k.trim().to_ascii_lowercase())
        .collect();
    if presets
        .items
        .iter()
        .filter_map(|p| p.draft.shortcut.as_ref())
        .any(|key| keys.contains(&key.trim().to_ascii_lowercase()))
    {
        return Err(invalid("앱 단축키와 프리셋 단축키가 겹칩니다."));
    }
    Ok(())
}

trait Document: Serialize + DeserializeOwned {
    const NAME: &'static str;
    fn initial() -> Self;
    fn check(&self) -> Result<()>;
}

impl Document for PresetList {
    const NAME: &'static str = "presets";
    fn initial() -> Self {
        Self {
            v: 1,
            revision: 0,
            items: builtins(),
            deleted_builtin_ids: vec![],
        }
    }
    fn check(&self) -> Result<()> {
        validate_list(self)
    }
}

impl Document for Settings {
    const NAME: &'static str = "settings";
    fn initial() -> Self {
        Self {
            v: 1,
            revision: 0,
            theme_mode: "system".into(),
            color_palette: "cobalt".into(),
            locale: None,
            default_output_folder: None,
            app_shortcuts: BTreeMap::new(),
        }
    }
    fn check(&self) -> Result<()> {
        validate_settings(self)
    }
}

fn write_atomic(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut temp = NamedTempFile::new_in(
        path.parent()
            .ok_or_else(|| invalid("저장 폴더가 없습니다."))?,
    )
    .map_err(storage_error)?;
    serde_json::to_writer_pretty(&mut temp, value).map_err(storage_error)?;
    temp.write_all(b"\n").map_err(storage_error)?;
    temp.as_file().sync_all().map_err(storage_error)?;
    temp.persist(path).map_err(storage_error)?;
    Ok(())
}

enum Read<T> {
    Valid(T),
    Missing,
    Corrupt,
    Future,
}

fn read_document<D: Document>(path: &Path) -> Result<Read<D>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Read::Missing),
        Err(e) => return Err(storage_error(e)),
    };
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let raw: serde_json::Value = match serde_json::from_slice(bytes) {
        Ok(raw) => raw,
        Err(_) => return Ok(Read::Corrupt),
    };
    if raw.get("v").and_then(|v| v.as_u64()).is_some_and(|v| v > 1) {
        return Ok(Read::Future);
    }
    match serde_json::from_value::<D>(raw) {
        Ok(value) if value.check().is_ok() => Ok(Read::Valid(value)),
        _ => Ok(Read::Corrupt),
    }
}

struct Copies<D> {
    primary: Read<D>,
    backup: Read<D>,
}

impl<D> Copies<D> {
    fn has_future_schema(&self) -> bool {
        matches!(self.primary, Read::Future) || matches!(self.backup, Read::Future)
    }
}

struct Snapshot {
    presets: PresetList,
    settings: Settings,
    read_only: bool,
}

impl Snapshot {
    fn ensure_writable(&self) -> Result<()> {
        if self.read_only {
            return Err(ApiError::new(
                "readOnlyStorage",
                "더 최신 버전에서 저장한 파일을 보호하기 위해 읽기 전용으로 열었습니다.",
            ));
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Storage {
    dir: PathBuf,
}

impl Storage {
    pub fn open(dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&dir).map_err(storage_error)?;
        let storage = Self { dir };
        {
            let _guard = storage.lock()?;
            storage.snapshot()?;
        }
        Ok(storage)
    }

    // Opening a separate handle per transaction serializes separate windows AND processes.
    fn lock(&self) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.dir.join("settings.lock"))
            .map_err(storage_error)?;
        file.lock().map_err(storage_error)?;
        Ok(file)
    }

    fn paths<D: Document>(&self) -> (PathBuf, PathBuf) {
        (
            self.dir.join(format!("{}.json", D::NAME)),
            self.dir.join(format!("{}.json.bak", D::NAME)),
        )
    }

    fn quarantine(&self, path: &Path) -> Result<()> {
        let name = path
            .file_name()
            .ok_or_else(|| invalid("저장 파일 이름이 없습니다."))?
            .to_string_lossy();
        fs::rename(
            path,
            self.dir.join(format!("{name}.corrupt-{}", Uuid::new_v4())),
        )
        .map_err(storage_error)
    }

    fn inspect<D: Document>(&self) -> Result<Copies<D>> {
        let (path, bak) = self.paths::<D>();
        let primary = read_document(&path)?;
        let backup = match primary {
            Read::Missing | Read::Corrupt => read_document(&bak)?,
            _ => Read::Missing,
        };
        Ok(Copies { primary, backup })
    }

    fn resolve<D: Document>(&self, copies: Copies<D>, read_only: bool) -> Result<D> {
        let (path, bak) = self.paths::<D>();
        match copies.primary {
            Read::Valid(value) => return Ok(value),
            Read::Future => return Ok(D::initial()),
            Read::Corrupt if !read_only => self.quarantine(&path)?,
            _ => (),
        }
        let value = match copies.backup {
            Read::Valid(value) => value,
            Read::Corrupt if !read_only => {
                self.quarantine(&bak)?;
                D::initial()
            }
            _ => D::initial(),
        };
        if !read_only {
            write_atomic(&path, &value)?;
        }
        Ok(value)
    }

    fn snapshot(&self) -> Result<Snapshot> {
        let presets = self.inspect::<PresetList>()?;
        let settings = self.inspect::<Settings>()?;
        let read_only = presets.has_future_schema() || settings.has_future_schema();
        Ok(Snapshot {
            presets: self.resolve(presets, read_only)?,
            settings: self.resolve(settings, read_only)?,
            read_only,
        })
    }

    fn persist<D: Document>(&self, previous: &D, next: &D) -> Result<()> {
        let (path, bak) = self.paths::<D>();
        write_atomic(&bak, previous)?;
        write_atomic(&path, next)
    }

    pub fn presets(&self) -> Result<PresetList> {
        let _guard = self.lock()?;
        Ok(self.snapshot()?.presets)
    }

    pub fn settings(&self) -> Result<Settings> {
        let _guard = self.lock()?;
        Ok(self.snapshot()?.settings)
    }

    /// Whether writes are refused with `readOnlyStorage` (a newer schema version is on disk).
    pub fn is_read_only(&self) -> Result<bool> {
        let _guard = self.lock()?;
        Ok(self.snapshot()?.read_only)
    }

    pub fn save(&self, mut next: Settings, expected: u64, inputs: &Inputs) -> Result<Settings> {
        let _guard = self.lock()?;
        let snapshot = self.snapshot()?;
        snapshot.ensure_writable()?;
        let previous = snapshot.settings;
        next.revision = revision(previous.revision, expected)?;
        next.check()?;
        validate_shortcuts(&snapshot.presets, &next)?;
        if next.default_output_folder != previous.default_output_folder
            && let Some(folder) = next
                .default_output_folder
                .as_deref()
                .filter(|s| !s.is_empty())
            && (!Path::new(folder).is_absolute() || !inputs.known_folder(Path::new(folder)))
        {
            return Err(ApiError::new(
                "destinationUnavailable",
                "먼저 출력 폴더를 선택해 주세요.",
            ));
        }
        self.persist(&previous, &next)?;
        Ok(next)
    }

    fn edit(
        &self,
        expected: u64,
        change: impl FnOnce(&mut PresetList, &Settings) -> Result<()>,
    ) -> Result<PresetList> {
        let _guard = self.lock()?;
        let snapshot = self.snapshot()?;
        snapshot.ensure_writable()?;
        let previous = snapshot.presets;
        let mut next = previous.clone();
        next.revision = revision(previous.revision, expected)?;
        change(&mut next, &snapshot.settings)?;
        next.check()?;
        validate_shortcuts(&next, &snapshot.settings)?;
        self.persist(&previous, &next)?;
        Ok(next)
    }

    pub fn create(&self, mut draft: PresetDraft, expected: u64) -> Result<PresetList> {
        draft.name = draft.name.trim().to_owned();
        self.edit(expected, move |list, _| {
            list.items.push(Preset {
                id: Uuid::new_v4().to_string(),
                builtin_id: None,
                modified: false,
                draft,
            });
            Ok(())
        })
    }
    pub fn update(&self, id: &str, mut draft: PresetDraft, expected: u64) -> Result<PresetList> {
        draft.name = draft.name.trim().to_owned();
        self.edit(expected, move |list, _| {
            let p = list
                .items
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or_else(|| invalid("프리셋을 찾을 수 없습니다."))?;
            if let Some(factory) = builtins().into_iter().find(|d| d.id == id) {
                p.modified = draft != factory.draft;
            }
            p.draft = draft;
            Ok(())
        })
    }
    pub fn delete(&self, id: &str, expected: u64) -> Result<PresetList> {
        self.edit(expected, |list, _| {
            let index = list
                .items
                .iter()
                .position(|p| p.id == id)
                .ok_or_else(|| invalid("프리셋을 찾을 수 없습니다."))?;
            if let Some(builtin) = list.items.remove(index).builtin_id {
                list.deleted_builtin_ids.push(builtin);
            }
            Ok(())
        })
    }
    pub fn reorder(&self, ids: &[String], expected: u64) -> Result<PresetList> {
        self.edit(expected, |list, _| {
            if ids.len() != list.items.len() {
                return Err(invalid("모든 항목의 순서를 지정해 주세요."));
            }
            let mut items: BTreeMap<_, _> = std::mem::take(&mut list.items)
                .into_iter()
                .map(|p| (p.id.clone(), p))
                .collect();
            list.items = ids
                .iter()
                .map(|id| {
                    items
                        .remove(id)
                        .ok_or_else(|| invalid("순서에 중복 또는 알 수 없는 ID가 있습니다."))
                })
                .collect::<Result<_>>()?;
            Ok(())
        })
    }
    pub fn reset(&self, id: &str, expected: u64) -> Result<PresetList> {
        self.edit(expected, |list, settings| {
            let (index, factory) = builtins()
                .into_iter()
                .enumerate()
                .find(|(_, d)| d.id == id)
                .ok_or_else(|| invalid("내장 프리셋만 복원할 수 있습니다."))?;
            restore_factories(list, [(index, factory)], settings);
            Ok(())
        })
    }
    pub fn restore(&self, expected: u64) -> Result<PresetList> {
        self.edit(expected, |list, settings| {
            restore_factories(list, builtins().into_iter().enumerate(), settings);
            Ok(())
        })
    }
}

fn restore_factories(
    list: &mut PresetList,
    factories: impl IntoIterator<Item = (usize, Preset)>,
    settings: &Settings,
) {
    let mut restored_ids = HashSet::new();
    let mut restored_names = HashSet::new();
    for (index, factory) in factories {
        restored_ids.insert(factory.id.clone());
        restored_names.insert(factory.draft.name.to_lowercase());
        list.deleted_builtin_ids.retain(|id| id != &factory.id);
        if let Some(preset) = list.items.iter_mut().find(|p| p.id == factory.id) {
            *preset = factory;
        } else {
            list.items.insert(index.min(list.items.len()), factory);
        }
    }

    let mut names: HashSet<_> = list
        .items
        .iter()
        .map(|p| p.draft.name.trim().to_lowercase())
        .collect();
    let mut assigned: HashSet<_> = settings
        .app_shortcuts
        .values()
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    for preset in list
        .items
        .iter_mut()
        .filter(|p| !restored_ids.contains(&p.id))
    {
        if let Some(key) = &preset.draft.shortcut {
            assigned.insert(key.to_ascii_lowercase());
        }
        let name = preset.draft.name.trim();
        if restored_names.contains(&name.to_lowercase()) {
            let mut suffix = 2;
            loop {
                let candidate = format!("{name} ({suffix})");
                if names.insert(candidate.to_lowercase()) {
                    preset.draft.name = candidate;
                    if preset.builtin_id.is_some() {
                        preset.modified = true;
                    }
                    break;
                }
                suffix += 1;
            }
        }
    }
    for preset in list
        .items
        .iter_mut()
        .filter(|p| restored_ids.contains(&p.id))
    {
        if preset
            .draft
            .shortcut
            .as_ref()
            .is_some_and(|key| assigned.contains(&key.to_ascii_lowercase()))
        {
            preset.draft.shortcut = None;
        }
    }
}

async fn with_storage<T: Send + 'static>(
    storage: State<'_, Storage>,
    operation: impl FnOnce(&Storage) -> Result<T> + Send + 'static,
) -> Result<T> {
    let storage = storage.inner().clone();
    tauri::async_runtime::spawn_blocking(move || operation(&storage))
        .await
        .map_err(storage_error)?
}

#[tauri::command]
pub async fn list_presets(storage: State<'_, Storage>) -> Result<PresetList> {
    with_storage(storage, Storage::presets).await
}
#[tauri::command]
pub async fn create_preset(
    storage: State<'_, Storage>,
    draft: PresetDraft,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.create(draft, expected_revision)).await
}
#[tauri::command]
pub async fn update_preset(
    storage: State<'_, Storage>,
    id: String,
    draft: PresetDraft,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.update(&id, draft, expected_revision)).await
}
#[tauri::command]
pub async fn delete_preset(
    storage: State<'_, Storage>,
    id: String,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.delete(&id, expected_revision)).await
}
#[tauri::command]
pub async fn reorder_presets(
    storage: State<'_, Storage>,
    ids: Vec<String>,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.reorder(&ids, expected_revision)).await
}
#[tauri::command]
pub async fn reset_builtin_preset(
    storage: State<'_, Storage>,
    id: String,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.reset(&id, expected_revision)).await
}
#[tauri::command]
pub async fn restore_builtin_presets(
    storage: State<'_, Storage>,
    expected_revision: u64,
) -> Result<PresetList> {
    with_storage(storage, move |s| s.restore(expected_revision)).await
}
#[tauri::command]
pub async fn load_settings(storage: State<'_, Storage>) -> Result<Settings> {
    with_storage(storage, Storage::settings).await
}
#[tauri::command]
pub async fn save_settings(
    storage: State<'_, Storage>,
    inputs: State<'_, Inputs>,
    settings: Settings,
    expected_revision: u64,
) -> Result<Settings> {
    let inputs = inputs.inner().clone();
    with_storage(storage, move |s| {
        s.save(settings, expected_revision, &inputs)
    })
    .await
}
