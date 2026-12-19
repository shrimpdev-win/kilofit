pub mod fs;
mod header;

use crate::model::*;
use fs::{FileKey, Stamp};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

pub(crate) fn id() -> String {
    Uuid::new_v4().to_string()
}
pub(crate) fn error(code: &str) -> ApiError {
    ApiError::new(
        code,
        match code {
            "unknownQueue" => "대기열을 찾을 수 없습니다.",
            "revisionConflict" => "대기열이 변경되었습니다. 새로 고친 뒤 다시 시도하세요.",
            "inputChanged" => "입력 파일이 변경되었습니다. 다시 추가하세요.",
            "destinationUnavailable" => "승인한 출력 폴더를 사용할 수 없습니다.",
            "invalidSelection" => "선택한 항목을 확인하세요.",
            "invalidPattern" => "파일 이름 패턴을 확인하세요.",
            "sourceProtected" => "다른 입력 원본은 교체할 수 없습니다.",
            "approvalRequired" => "파일 교체에 대한 확인이 필요합니다.",
            "targetChanged" => "확인한 출력 파일이 변경되었습니다. 실행 계획을 다시 확인하세요.",
            "outputConflict" => "같은 실행에서 생성한 파일은 덮어쓸 수 없습니다.",
            "sourceFormatMismatch" => "원본을 교체하려면 원본과 같은 형식을 선택하세요.",
            "formatMismatch" => "확장자와 이미지의 실제 형식이 일치하지 않습니다.",
            "cloudUnavailable" => {
                "클라우드 파일을 읽을 수 없습니다. 오프라인 사용 가능 상태를 확인하세요."
            }
            "accessDenied" => "파일을 읽을 권한이 없습니다.",
            _ => "요청을 완료할 수 없습니다.",
        },
    )
}
pub(crate) fn io_error(err: std::io::Error) -> ApiError {
    let code = match err.raw_os_error() {
        Some(112 | 39) if cfg!(windows) => "diskFull",
        Some(28) if cfg!(unix) => "diskFull",
        Some(32 | 33) if cfg!(windows) => "fileLocked",
        Some(21 | 53 | 55 | 64 | 67 | 1005 | 1167 | 1231) if cfg!(windows) => {
            "destinationUnavailable"
        }
        _ if err.kind() == std::io::ErrorKind::PermissionDenied => "accessDenied",
        _ if matches!(
            err.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotConnected
        ) =>
        {
            "destinationUnavailable"
        }
        _ => "writeFailed",
    };
    ApiError::new(code, format!("파일 작업을 완료하지 못했습니다. {err}"))
}

#[derive(Debug, Clone)]
pub struct Source {
    pub(crate) jpeg_channels: u8,
    pub(crate) jpeg_coefficient_bytes: u64,
    pub(crate) jpeg_progressive: bool,
    pub path: PathBuf,
    pub root: PathBuf,
    pub item: QueueItem,
    pub(crate) stamp: Stamp,
}
impl Source {
    pub fn verify(&self) -> Result<(), ApiError> {
        if !matches!(fs::is_link(&self.path), Ok(false))
            || Stamp::read(&self.path).ok().as_ref() != Some(&self.stamp)
        {
            return Err(error("inputChanged"));
        }
        Ok(())
    }
}

fn empty_report() -> ScanReport {
    ScanReport {
        duplicates: 0,
        unsupported: vec![],
        denied: vec![],
    }
}
struct Queue {
    id: String,
    revision: u64,
    generation: u64,
    entries: Vec<Source>,
    /// Positions in `entries`, rebuilt whenever entries are removed.
    id_index: HashMap<String, usize>,
    path_index: HashMap<PathBuf, usize>,
    keys: HashSet<FileKey>,
    active: HashSet<String>,
    removed: HashSet<FileKey>,
    report: ScanReport,
    folders: HashMap<String, PathBuf>,
}
impl Default for Queue {
    fn default() -> Self {
        Self {
            id: id(),
            revision: 0,
            generation: 0,
            entries: vec![],
            id_index: HashMap::new(),
            path_index: HashMap::new(),
            keys: HashSet::new(),
            active: HashSet::new(),
            removed: HashSet::new(),
            report: empty_report(),
            folders: HashMap::new(),
        }
    }
}
impl Queue {
    fn push(&mut self, source: Source) {
        let index = self.entries.len();
        self.keys.insert(source.stamp.key.clone());
        self.path_index.insert(source.path.clone(), index);
        self.id_index.insert(source.item.id.clone(), index);
        self.entries.push(source);
    }
    fn reindex(&mut self) {
        self.id_index.clear();
        self.path_index.clear();
        for (index, source) in self.entries.iter().enumerate() {
            self.id_index.insert(source.item.id.clone(), index);
            self.path_index.insert(source.path.clone(), index);
        }
    }
    fn by_id(&self, id: &str) -> Option<&Source> {
        self.id_index.get(id).map(|&index| &self.entries[index])
    }
    /// Replaces the file behind an entry. The caller advances `revision` once
    /// for the whole change.
    fn refresh(&mut self, index: usize, mut new: Source) {
        let old = &self.entries[index];
        self.keys.remove(&old.stamp.key);
        self.keys.insert(new.stamp.key.clone());
        new.item.id.clone_from(&old.item.id);
        new.root.clone_from(&old.root);
        new.item.relative_dir.clone_from(&old.item.relative_dir);
        if let Some(thumb) = &mut new.item.thumb {
            thumb.rev = self.revision + 1;
            thumb.url = format!(
                "http://imgbatch.localhost/thumb/{}?rev={}",
                new.item.id, thumb.rev
            );
        }
        self.entries[index] = new;
    }
    fn check(&self, queue: &str, revision: Option<u64>) -> Result<(), ApiError> {
        if self.id != queue {
            return Err(error("unknownQueue"));
        }
        if revision.is_some_and(|r| r != self.revision) {
            return Err(error("revisionConflict"));
        }
        Ok(())
    }
    fn default_dir(&self) -> Option<PathBuf> {
        let root = &self.entries.first()?.root;
        self.entries
            .iter()
            .all(|s| s.root == *root)
            .then(|| root.join("output"))
    }
}
#[derive(Clone, Default)]
pub struct Inputs(Arc<Mutex<Queue>>);

struct ActiveScan<'a> {
    inputs: &'a Inputs,
    id: String,
}

impl Drop for ActiveScan<'_> {
    fn drop(&mut self) {
        let mut q = self.inputs.lock();
        q.active.remove(&self.id);
        if q.active.is_empty() {
            q.removed.clear();
        }
    }
}

const REPORT_LIMIT: usize = 500;
/// Scanned files join the queue in groups, so a large folder neither contends
/// for the queue per file nor invalidates every page the UI is loading.
const SCAN_CHUNK: usize = 64;
/// A slow disk still shows its first files promptly.
const SCAN_FLUSH_INTERVAL: Duration = Duration::from_millis(150);

fn record_outcome(item: &mut QueueItem, row: &Row, format: &str) {
    item.outcome.clone_from(&row.outcome);
    item.reason.clone_from(&row.reason);
    item.output_bytes = row.output_bytes;
    item.output_name.clone_from(&row.output_name);
    item.output_width = row.width;
    item.output_height = row.height;
    item.output_format = row.output_bytes.map(|_| format.to_owned());
}

fn query_matches(s: &Source, query: &str, filter: &QueueFilter) -> bool {
    let item = &s.item;
    (query.is_empty()
        || item.display_name.to_lowercase().contains(query)
        || item.relative_dir.to_lowercase().contains(query))
        && (filter.formats.is_empty()
            || filter
                .formats
                .iter()
                .any(|f| f.eq_ignore_ascii_case(&item.format)))
        && (filter.states.is_empty() || filter.states.contains(&item.outcome))
}

impl Inputs {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn queue_id(&self) -> String {
        self.lock().id.clone()
    }
    pub fn sources(
        &self,
        queue_id: &str,
        ids: &[String],
        revision: Option<u64>,
    ) -> Result<Vec<Source>, ApiError> {
        let q = self.lock();
        q.check(queue_id, revision)?;
        let mut seen = HashSet::new();
        ids.iter()
            .map(|id| {
                if !seen.insert(id) {
                    return Err(error("invalidSelection"));
                }
                q.by_id(id)
                    .cloned()
                    .ok_or_else(|| error("invalidSelection"))
            })
            .collect()
    }
    pub fn by_id(&self, id: &str) -> Option<Source> {
        self.lock().by_id(id).cloned()
    }
    pub fn all_sources(&self) -> Vec<Source> {
        self.lock().entries.clone()
    }
    pub fn apply(&self, queue_id: &str, row: &Row, format: &str) {
        let refreshed = row
            .output_path
            .as_deref()
            .filter(|_| matches!(row.outcome.as_str(), "written" | "keptOriginal"))
            .and_then(|p| {
                let old = self.by_id(&row.id)?;
                if old.path != Path::new(p) && Path::new(&fs::display(&old.path)) != Path::new(p) {
                    return None;
                }
                let new = read_source(&old.path, &old.root).ok();
                Some((old.stamp, new))
            });
        let mut q = self.lock();
        if q.id != queue_id {
            return;
        }
        let Some(&index) = q.id_index.get(&row.id) else {
            return;
        };
        if let Some((old, new)) = refreshed
            && q.entries[index].stamp == old
        {
            if let Some(new) = new {
                q.refresh(index, new);
            } else {
                // Preserve the committed result, but never serve a stale preview.
                q.entries[index].item.thumb = None;
            }
        }
        record_outcome(&mut q.entries[index].item, row, format);
        q.revision += 1;
    }
    /// Records rows that wrote no file, such as canceled ones, as one change.
    pub(crate) fn apply_many<'a>(
        &self,
        queue_id: &str,
        rows: impl IntoIterator<Item = (&'a Row, &'a str)>,
    ) {
        let mut q = self.lock();
        if q.id != queue_id {
            return;
        }
        let mut changed = false;
        for (row, format) in rows {
            debug_assert!(row.output_path.is_none());
            if let Some(&index) = q.id_index.get(&row.id) {
                record_outcome(&mut q.entries[index].item, row, format);
                changed = true;
            }
        }
        q.revision += u64::from(changed);
    }
    pub fn known_folder(&self, path: &Path) -> bool {
        let q = self.lock();
        let Ok(path) = path.canonicalize() else {
            return false;
        };
        q.folders.values().any(|p| *p == path) || q.default_dir().is_some_and(|dir| dir == path)
    }
    pub(crate) fn register_folder(&self, path: &Path) -> Result<OutputFolderRef, ApiError> {
        let _guards = crate::output::check_directory(path, false)?;
        if !path.is_dir() {
            return Err(error("destinationUnavailable"));
        }
        let path = path.canonicalize().map_err(io_error)?;
        let display_path = fs::display(&path);
        let mut queue = self.lock();
        let folder_id = if let Some((id, _)) = queue.folders.iter().find(|(_, p)| **p == path) {
            id.clone()
        } else {
            let folder_id = id();
            queue.folders.insert(folder_id.clone(), path);
            folder_id
        };
        Ok(OutputFolderRef {
            folder_id,
            display_path,
        })
    }
    pub fn output_dir(&self, queue_id: &str, d: &Destination) -> Result<PathBuf, ApiError> {
        let q = self.lock();
        q.check(queue_id, None)?;
        if d.replace_source {
            return q
                .entries
                .first()
                .map(|s| s.root.clone())
                .ok_or_else(|| error("invalidSelection"));
        }
        if let Some(id) = d.folder_id.as_ref() {
            return q
                .folders
                .get(id)
                .cloned()
                .ok_or_else(|| error("destinationUnavailable"));
        }
        let default = q.default_dir();
        if let Some(s) = d.folder_path.as_deref().filter(|s| !s.trim().is_empty()) {
            let proposed = Path::new(s);
            if !proposed.is_absolute() {
                return Err(error("destinationUnavailable"));
            }
            if let Some(p) = default.as_ref()
                && (p == proposed || Path::new(&fs::display(p)) == proposed)
            {
                return Ok(p.clone());
            }
            let path = proposed.canonicalize().map_err(io_error)?;
            if q.folders.values().any(|p| *p == path) {
                return Ok(path);
            }
            return Err(error("destinationUnavailable"));
        }
        default.ok_or_else(|| error("destinationUnavailable"))
    }

    /// Adds the files scanned so far under one lock and one revision.
    fn flush(&self, scan: &mut Scan) {
        scan.flushed = Instant::now();
        if scan.pending.is_empty() {
            return;
        }
        let mut q = self.lock();
        let sources = std::mem::take(&mut scan.pending);
        if q.generation != scan.generation {
            return;
        }
        let mut added = 0;
        for source in sources {
            if q.removed.contains(&source.stamp.key) {
                continue;
            }
            let known = q.path_index.get(&source.path).copied();
            if let Some(i) = known
                && q.entries[i].stamp != source.stamp
                && (q.entries[i].stamp.key == source.stamp.key
                    || !q.keys.contains(&source.stamp.key))
            {
                q.refresh(i, source);
                added += 1;
            } else if known.is_some() || q.keys.contains(&source.stamp.key) {
                scan.result.report.duplicates += 1;
            } else {
                q.push(source);
                added += 1;
            }
        }
        scan.result.added += added;
        q.revision += u64::from(added > 0);
    }
    pub fn import(
        &self,
        queue_id: &str,
        paths: Vec<PathBuf>,
        recursive: bool,
    ) -> Result<ScanResult, ApiError> {
        let active = ActiveScan {
            inputs: self,
            id: id(),
        };
        let (generation, excluded) = {
            let mut q = self.lock();
            q.check(queue_id, None)?;
            q.active.insert(active.id.clone());
            let mut excluded: HashSet<_> = q
                .folders
                .values()
                .map(|p| crate::output::path_key(p))
                .collect();
            excluded.extend(q.default_dir().map(|p| crate::output::path_key(&p)));
            (q.generation, excluded)
        };
        let mut scan = Scan {
            generation,
            result: ScanResult {
                scan_id: active.id.clone(),
                added: 0,
                report: empty_report(),
            },
            pending: Vec::new(),
            flushed: Instant::now(),
        };
        for path in paths {
            if self.lock().generation != generation {
                break;
            }
            if !path.is_absolute()
                || path
                    .components()
                    .any(|c| c == std::path::Component::ParentDir)
            {
                scan.issue(&path, "invalidPath", true);
                continue;
            }
            let Some(_root_pins) = scan.pin_path(&path, None) else {
                continue;
            };
            let path = match path.canonicalize() {
                Ok(p) => p,
                Err(_) => {
                    scan.issue(&path, "accessDenied", true);
                    continue;
                }
            };
            if path.is_dir() {
                let root = path.clone();
                let default_output = crate::output::path_key(&root.join("output"));
                let mut stack = vec![path];
                let mut visited = HashSet::new();
                while let Some(dir) = stack.pop() {
                    if self.lock().generation != generation {
                        break;
                    }
                    if dir != root {
                        let key = crate::output::path_key(&dir);
                        if key == default_output || excluded.contains(&key) {
                            continue;
                        }
                    }
                    let Some(_dir_pins) = scan.pin_path(&dir, Some(&root)) else {
                        continue;
                    };
                    let key = match Stamp::read(&dir) {
                        Ok(s) => s.key,
                        Err(_) => {
                            scan.issue(&dir, "accessDenied", true);
                            continue;
                        }
                    };
                    if !visited.insert(key) {
                        continue;
                    }
                    let children = match std::fs::read_dir(&dir) {
                        Ok(v) => v,
                        Err(_) => {
                            scan.issue(&dir, "accessDenied", true);
                            continue;
                        }
                    };
                    for child in children {
                        if self.lock().generation != generation {
                            break;
                        }
                        let Ok(child) = child else {
                            scan.issue(&dir, "accessDenied", true);
                            continue;
                        };
                        let path = child.path();
                        let Some(_child_pin) = scan.pin_path(&path, Some(&dir)) else {
                            continue;
                        };
                        match child.file_type() {
                            Ok(t) if t.is_dir() => {
                                if recursive {
                                    stack.push(path)
                                }
                            }
                            Ok(t) if t.is_file() => self.scan_file(&mut scan, &path, &root),
                            Ok(_) => {}
                            Err(_) => scan.issue(&path, "accessDenied", true),
                        }
                    }
                }
            } else if let Some(root) = path.parent() {
                self.scan_file(&mut scan, &path, root)
            }
        }
        self.flush(&mut scan);
        let mut q = self.lock();
        if q.generation == generation {
            q.report.duplicates += scan.result.report.duplicates;
            let report = &mut q.report;
            for (stored, incoming) in [
                (&mut report.denied, &scan.result.report.denied),
                (&mut report.unsupported, &scan.result.report.unsupported),
            ] {
                stored.extend(
                    incoming
                        .iter()
                        .take(REPORT_LIMIT.saturating_sub(stored.len()))
                        .cloned(),
                );
            }
        }
        Ok(scan.result)
    }
    fn scan_file(&self, scan: &mut Scan, path: &Path, root: &Path) {
        let source = match read_source(path, root) {
            Ok(s) => s,
            Err(e) => {
                scan.issue(
                    path,
                    &e.code,
                    matches!(e.code.as_str(), "accessDenied" | "cloudUnavailable"),
                );
                return;
            }
        };
        scan.pending.push(source);
        if scan.pending.len() >= SCAN_CHUNK || scan.flushed.elapsed() >= SCAN_FLUSH_INTERVAL {
            self.flush(scan);
        }
    }
    pub fn list(
        &self,
        queue_id: &str,
        query: &str,
        sort: &QueueSort,
        filter: &QueueFilter,
        offset: usize,
        limit: usize,
    ) -> Result<QueuePage, ApiError> {
        let q = self.lock();
        q.check(queue_id, None)?;
        let query = query.trim().to_lowercase();
        let mut items = q
            .entries
            .iter()
            .filter(|s| query_matches(s, &query, filter))
            .collect::<Vec<_>>();
        match sort.by.as_str() {
            "order" => {}
            "name" => items.sort_by_cached_key(|s| s.item.display_name.to_lowercase()),
            "pixels" => items.sort_by_key(|s| u64::from(s.item.width) * u64::from(s.item.height)),
            "bytes" => items.sort_by_key(|s| s.item.bytes),
            "status" => items.sort_by_key(|s| s.item.outcome.as_str()),
            _ => return Err(error("invalidSelection")),
        }
        match sort.dir.as_str() {
            "desc" => items.reverse(),
            "asc" => {}
            _ => return Err(error("invalidSelection")),
        }
        let mut counts = QueueCounts {
            all: q.entries.len() as _,
            wait: 0,
            done: 0,
            warn: 0,
            fail: 0,
            by_format: Default::default(),
        };
        for s in &q.entries {
            *counts.by_format.entry(s.item.format.clone()).or_default() += 1;
            match s.item.outcome.as_str() {
                "written" | "keptOriginal" => counts.done += 1,
                "skipped" | "canceled" => counts.warn += 1,
                "failed" => counts.fail += 1,
                _ => counts.wait += 1,
            }
        }
        let matched = items.len();
        let limit = limit.clamp(1, 1000);
        let end = offset.saturating_add(limit);
        Ok(QueuePage {
            queue_id: q.id.clone(),
            revision: q.revision,
            total_count: q.entries.len() as _,
            matched_count: matched as _,
            counts,
            items: items
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|s| s.item.clone())
                .collect(),
            next_cursor: (end < matched).then(|| end.to_string()),
            active_scan_ids: q.active.iter().cloned().collect(),
            report: q.report.clone(),
            default_output_path: q.default_dir().map(|p| fs::display(&p)),
        })
    }
    fn remove(
        &self,
        id: &str,
        ids: Option<Vec<String>>,
        revision: u64,
    ) -> Result<serde_json::Value, ApiError> {
        let mut q = self.lock();
        q.check(id, Some(revision))?;
        let old = q.entries.len();
        if let Some(ids) = ids {
            let ids: HashSet<_> = ids.into_iter().collect();
            let removed: Vec<_> = ids
                .iter()
                .filter_map(|id| q.by_id(id))
                .map(|s| s.stamp.key.clone())
                .collect();
            if removed.len() != ids.len() {
                return Err(error("invalidSelection"));
            }
            for key in removed {
                q.keys.remove(&key);
                if !q.active.is_empty() {
                    q.removed.insert(key);
                }
            }
            q.entries.retain(|s| !ids.contains(&s.item.id));
            q.reindex();
        } else {
            q.entries.clear();
            q.reindex();
            q.keys.clear();
            q.active.clear();
            q.removed.clear();
            q.report = empty_report();
            q.generation += 1;
        }
        q.revision += 1;
        Ok(serde_json::json!({"revision":q.revision,"removed":old-q.entries.len()}))
    }
}
struct Scan {
    generation: u64,
    result: ScanResult,
    pending: Vec<Source>,
    flushed: Instant,
}
impl Scan {
    fn pin_path(&mut self, path: &Path, pinned_parent: Option<&Path>) -> Option<Vec<File>> {
        let parts: Vec<_> = path
            .ancestors()
            .take_while(|p| Some(*p) != pinned_parent)
            .collect();
        #[cfg(windows)]
        let mut pins = Vec::with_capacity(parts.len());
        #[cfg(not(windows))]
        let pins = Vec::new();
        for part in parts.into_iter().rev() {
            // Deny rename/delete before checking the entry and keep the parent pinned
            // through canonicalization, enumeration and header reads.
            #[cfg(windows)]
            match fs::open_object(part, true) {
                Ok(file) => pins.push(file),
                Err(_) => {
                    self.issue(path, "accessDenied", true);
                    return None;
                }
            }
            match fs::is_link(part) {
                Ok(false) => {}
                Ok(true) => {
                    self.issue(path, "linkedPath", false);
                    return None;
                }
                Err(_) => {
                    self.issue(path, "accessDenied", true);
                    return None;
                }
            }
        }
        Some(pins)
    }

    fn issue(&mut self, path: &Path, code: &str, denied: bool) {
        let issues = if denied {
            &mut self.result.report.denied
        } else {
            &mut self.result.report.unsupported
        };
        if issues.len() < REPORT_LIMIT {
            issues.push(ScanIssue {
                display_name: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                code: code.into(),
            });
        }
    }
}

fn read_source(path: &Path, root: &Path) -> Result<Source, ApiError> {
    let file = File::open(path).map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::PermissionDenied
            || e.kind() == std::io::ErrorKind::NotFound
        {
            "accessDenied"
        } else {
            "cloudUnavailable"
        };
        error(code)
    })?;
    let stamp = Stamp::from_file(path, &file).map_err(|_| error("accessDenied"))?;
    let h = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| header::read(file)))
        .map_err(|_| error("invalidImage"))??;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(
        (ext.as_str(), h.format),
        ("jpg" | "jpe" | "jpeg" | "jfif", "jpeg") | ("png", "png") | ("webp", "webp")
    ) {
        return Err(error("formatMismatch"));
    }
    let item_id = id();
    let rev = 1;
    let scale = 160.0 / f64::from(h.width.max(h.height));
    let thumb = ImageRef {
        url: format!("http://imgbatch.localhost/thumb/{item_id}"),
        rev,
        width: (f64::from(h.width) * scale.min(1.)).round().max(1.) as u32,
        height: (f64::from(h.height) * scale.min(1.)).round().max(1.) as u32,
    };
    Ok(Source {
        jpeg_channels: h.jpeg_channels,
        jpeg_coefficient_bytes: h.jpeg_coefficient_bytes,
        jpeg_progressive: h.jpeg_progressive,
        path: path.to_owned(),
        root: root.to_owned(),
        item: QueueItem {
            id: item_id,
            display_name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            relative_dir: path
                .parent()
                .and_then(|p| p.strip_prefix(root).ok())
                .unwrap_or(Path::new(""))
                .to_string_lossy()
                .into_owned(),
            format: h.format.into(),
            bytes: stamp.len,
            width: h.width,
            height: h.height,
            has_alpha: h.alpha,
            has_exif: h.exif,
            outcome: "queued".into(),
            reason: None,
            output_bytes: None,
            output_width: None,
            output_height: None,
            output_format: None,
            output_name: None,
            thumb: Some(thumb),
        },
        stamp,
    })
}

#[tauri::command]
pub fn open_queue(inputs: State<'_, Inputs>) -> serde_json::Value {
    serde_json::json!({"queueId":inputs.queue_id()})
}
#[tauri::command]
pub async fn import_paths(
    inputs: State<'_, Inputs>,
    queue_id: String,
    paths: Vec<String>,
    recursive: bool,
) -> Result<ScanResult, ApiError> {
    let inputs = inputs.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        inputs.import(
            &queue_id,
            paths.into_iter().map(PathBuf::from).collect(),
            recursive,
        )
    })
    .await
    .map_err(|_| error("scanFailure"))?
}
#[tauri::command]
pub async fn pick_inputs(
    app: AppHandle,
    inputs: State<'_, Inputs>,
    queue_id: String,
    kind: String,
    recursive: bool,
) -> Result<Option<ScanResult>, ApiError> {
    let inputs = inputs.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let pick = app.dialog().file();
        let paths = match kind.as_str() {
            "files" => pick
                .add_filter("Images", &["jpg", "jpeg", "jpe", "jfif", "png", "webp"])
                .blocking_pick_files(),
            "folder" => pick.blocking_pick_folder().map(|p| vec![p]),
            _ => return Err(error("invalidSelection")),
        };
        paths
            .map(|paths| {
                let paths = paths
                    .into_iter()
                    .map(|p| p.into_path().map_err(|_| error("invalidSelection")))
                    .collect::<Result<_, _>>()?;
                inputs.import(&queue_id, paths, recursive)
            })
            .transpose()
    })
    .await
    .map_err(|_| error("scanFailure"))?
}
/// Queue locks can be contended by a scan, and sorting a large queue takes
/// time. Neither may hold up the window's event loop.
async fn background<T: Send + 'static>(
    inputs: State<'_, Inputs>,
    work: impl FnOnce(&Inputs) -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let inputs = inputs.inner().clone();
    tauri::async_runtime::spawn_blocking(move || work(&inputs))
        .await
        .map_err(|_| error("queueFailure"))?
}
#[tauri::command]
pub async fn list_inputs(
    inputs: State<'_, Inputs>,
    queue_id: String,
    query: String,
    sort: QueueSort,
    filter: QueueFilter,
    offset: usize,
    limit: usize,
) -> Result<QueuePage, ApiError> {
    background(inputs, move |inputs| {
        inputs.list(&queue_id, &query, &sort, &filter, offset, limit)
    })
    .await
}
#[tauri::command]
pub async fn list_input_ids(
    inputs: State<'_, Inputs>,
    queue_id: String,
    query: String,
    filter: QueueFilter,
) -> Result<serde_json::Value, ApiError> {
    background(inputs, move |inputs| {
        let q = inputs.lock();
        q.check(&queue_id, None)?;
        let query = query.trim().to_lowercase();
        let ids = q
            .entries
            .iter()
            .filter(|s| query_matches(s, &query, &filter))
            .map(|s| &s.item.id)
            .collect::<Vec<_>>();
        Ok(serde_json::json!({"ids":ids,"revision":q.revision}))
    })
    .await
}
#[tauri::command]
pub async fn remove_inputs(
    inputs: State<'_, Inputs>,
    queue_id: String,
    ids: Vec<String>,
    expected_revision: u64,
) -> Result<serde_json::Value, ApiError> {
    background(inputs, move |inputs| {
        inputs.remove(&queue_id, Some(ids), expected_revision)
    })
    .await
}
#[tauri::command]
pub async fn clear_queue(
    inputs: State<'_, Inputs>,
    queue_id: String,
    expected_revision: u64,
) -> Result<serde_json::Value, ApiError> {
    background(inputs, move |inputs| {
        inputs.remove(&queue_id, None, expected_revision)
    })
    .await
}
#[tauri::command]
pub async fn pick_output(
    app: AppHandle,
    inputs: State<'_, Inputs>,
) -> Result<Option<OutputFolderRef>, ApiError> {
    let inputs = inputs.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(p) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let path = p.into_path().map_err(|_| error("destinationUnavailable"))?;
        inputs.register_folder(&path).map(Some)
    })
    .await
    .map_err(|_| error("destinationUnavailable"))?
}

#[cfg(test)]
mod scan_tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn default_output_exclusion_accepts_windows_case_variants() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("OuTPut");
        std::fs::create_dir(&output).unwrap();
        let image = image::GrayImage::new(2, 2);
        image.save(dir.path().join("input.png")).unwrap();
        image.save(output.join("previous.png")).unwrap();
        let inputs = Inputs::default();
        let result = inputs
            .import(&inputs.queue_id(), vec![dir.path().into()], true)
            .unwrap();
        assert_eq!(result.added, 1);
        assert_eq!(inputs.all_sources()[0].item.display_name, "input.png");
    }

    #[test]
    fn a_large_scan_advances_the_revision_per_chunk_and_keeps_the_index() {
        let dir = tempfile::tempdir().unwrap();
        let count = SCAN_CHUNK * 2 + 5;
        for i in 0..count {
            image::GrayImage::new(2, 2)
                .save(dir.path().join(format!("{i:04}.png")))
                .unwrap();
        }
        let inputs = Inputs::default();
        let queue = inputs.queue_id();
        let scan = || {
            inputs
                .import(&queue, vec![dir.path().to_path_buf()], false)
                .unwrap()
        };
        let started = Instant::now();
        assert_eq!(scan().added, count);
        // Chunks of 64 give three revisions; a slow disk may add timed ones.
        let timed = started.elapsed().as_millis() / SCAN_FLUSH_INTERVAL.as_millis();
        let revision = inputs.lock().revision;
        assert!(u128::from(revision) <= 3 + timed, "{revision}");

        let check_index = || {
            let q = inputs.lock();
            assert_eq!(q.id_index.len(), q.entries.len());
            assert_eq!(q.path_index.len(), q.entries.len());
            for (i, s) in q.entries.iter().enumerate() {
                assert_eq!(q.id_index[&s.item.id], i);
                assert_eq!(q.path_index[&s.path], i);
            }
        };
        check_index();
        // Repeating the scan finds only duplicates and changes nothing.
        let again = scan();
        assert_eq!((again.added, again.report.duplicates), (0, count));
        assert_eq!(inputs.lock().revision, revision);

        let sources = inputs.all_sources();
        let removed = sources[3].item.id.clone();
        inputs
            .remove(&queue, Some(vec![removed.clone()]), revision)
            .unwrap();
        check_index();
        assert!(inputs.by_id(&removed).is_none());
        let last = &sources[count - 1];
        assert_eq!(inputs.by_id(&last.item.id).unwrap().path, last.path);
    }

    #[test]
    fn applying_many_rows_is_one_revision_and_skips_removed_items() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.png", "b.png"] {
            image::GrayImage::new(2, 2)
                .save(dir.path().join(name))
                .unwrap();
        }
        let inputs = Inputs::default();
        let queue = inputs.queue_id();
        inputs
            .import(&queue, vec![dir.path().to_path_buf()], false)
            .unwrap();
        let rows: Vec<_> = inputs
            .all_sources()
            .into_iter()
            .map(|s| s.item.id)
            .chain(["removed".into()])
            .map(|id| Row {
                id,
                outcome: "canceled".into(),
                ..Default::default()
            })
            .collect();
        let before = inputs.lock().revision;
        inputs.apply_many("another queue", rows.iter().map(|r| (r, "png")));
        assert_eq!(inputs.lock().revision, before);
        inputs.apply_many(&queue, rows.iter().map(|r| (r, "png")));
        assert_eq!(inputs.lock().revision, before + 1);
        assert!(
            inputs
                .all_sources()
                .iter()
                .all(|s| s.item.outcome == "canceled")
        );
        inputs.apply_many(&queue, rows[2..].iter().map(|r| (r, "png")));
        assert_eq!(inputs.lock().revision, before + 1);
    }

    #[test]
    fn scan_issue_samples_are_bounded_and_only_expose_the_filename() {
        let inputs = Inputs::default();
        let queue = inputs.queue_id();
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.png");
        for _ in 0..2 {
            let result = inputs
                .import(&queue, vec![missing.clone(); REPORT_LIMIT + 1], false)
                .unwrap();
            assert_eq!(result.report.denied.len(), REPORT_LIMIT);
            assert!(
                result
                    .report
                    .denied
                    .iter()
                    .all(|i| i.display_name == "missing.png")
            );
        }
        assert_eq!(inputs.lock().report.denied.len(), REPORT_LIMIT);
        assert!(inputs.lock().active.is_empty());
    }

    #[test]
    fn unwinding_releases_the_last_scan_and_its_removal_history() {
        let inputs = Inputs::default();
        let caught = std::panic::catch_unwind(|| {
            let active = ActiveScan {
                inputs: &inputs,
                id: id(),
            };
            let mut queue = inputs.lock();
            queue.active.insert(active.id.clone());
            queue
                .removed
                .insert(FileKey::Path(PathBuf::from("removed.png")));
            drop(queue);
            panic!("scan interrupted");
        });
        assert!(caught.is_err());
        let queue = inputs.lock();
        assert!(queue.active.is_empty() && queue.removed.is_empty());
    }
}

#[cfg(all(test, windows))]
mod io_tests {
    use super::io_error;
    #[test]
    fn only_destination_failures_block_the_queue() {
        for (win32, code) in [
            (112, "diskFull"),
            (32, "fileLocked"),
            (5, "accessDenied"),
            (1167, "destinationUnavailable"),
            (3, "destinationUnavailable"),
            (87, "writeFailed"),
        ] {
            assert_eq!(
                io_error(std::io::Error::from_raw_os_error(win32)).code,
                code
            );
        }
    }
}
