mod journal;
use crate::inputs::{
    Source, error,
    fs::{self, FileKey, Stamp},
    io_error,
};
use crate::model::{ApiError, Destination};
pub use journal::Journal;
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tempfile::NamedTempFile;

pub(crate) fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(path) = path.to_str() {
        return PathBuf::from(path.to_lowercase());
    }
    path.to_owned()
}

fn file_key(key: &FileKey) -> FileKey {
    match key {
        FileKey::Object(_, _) => key.clone(),
        FileKey::Path(path) => FileKey::Path(path_key(path)),
    }
}

fn same_stamp(a: &Stamp, b: &Stamp) -> bool {
    a.len == b.len && a.modified == b.modified && file_key(&a.key) == file_key(&b.key)
}

fn valid_component(s: &str) -> bool {
    if s.trim().is_empty()
        || matches!(s, "." | "..")
        || s.ends_with(['.', ' '])
        || s.encode_utf16().count() > 255
        || s.chars()
            .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
    {
        return false;
    }
    let first = s.split('.').next().unwrap_or("").trim_end().to_uppercase();
    !matches!(
        first.as_str(),
        "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) && !["COM", "LPT"].iter().any(|p| {
        first.strip_prefix(p).is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn expand(pattern: &str, stem: &str, w: u32, h: u32, index: usize) -> Result<String, ApiError> {
    let mut output = String::new();
    let mut rest = pattern;
    while let Some((literal, tail)) = rest.split_once('{') {
        if literal.contains('}') {
            return Err(error("invalidPattern"));
        }
        let (token, next) = tail
            .split_once('}')
            .ok_or_else(|| error("invalidPattern"))?;
        output.push_str(literal);
        match token {
            "name" => output.push_str(stem),
            "width" => output.push_str(&w.to_string()),
            "height" => output.push_str(&h.to_string()),
            "index" => output.push_str(&index.to_string()),
            t if t.starts_with("index:0") => {
                let pad = t
                    .strip_prefix("index:0")
                    .and_then(|n| n.parse::<usize>().ok())
                    .filter(|n| (1..=9).contains(n))
                    .ok_or_else(|| error("invalidPattern"))?;
                output.push_str(&format!("{index:0pad$}"));
            }
            _ => return Err(error("invalidPattern")),
        }
        rest = next;
    }
    if rest.contains('}') {
        return Err(error("invalidPattern"));
    }
    output.push_str(rest);
    // A stem ending in dots can still form a legal final filename (e.g. trip..jpg).
    if output.trim().is_empty()
        || matches!(output.as_str(), "." | "..")
        || !valid_component(&format!("{output}.x"))
    {
        return Err(error("invalidPattern"));
    }
    Ok(output)
}

pub fn validate_pattern(pattern: &str) -> Result<(), ApiError> {
    if pattern.encode_utf16().count() > 255 {
        return Err(error("invalidPattern"));
    }
    expand(pattern, "image", 1, 1, 1).map(drop)
}
pub fn name(
    pattern: &str,
    src: &Source,
    width: u32,
    height: u32,
    index: usize,
    format: &str,
) -> Result<String, ApiError> {
    let ext = match format {
        "jpeg" => "jpg",
        "png" => "png",
        "webp" => "webp",
        _ => return Err(error("needFormat")),
    };
    let stem = src
        .path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| error("invalidPattern"))?;
    let stem = expand(pattern, stem, width, height, index)?;
    let filename = format!("{stem}.{ext}");
    if !valid_component(&filename) {
        return Err(error("invalidPattern"));
    }
    Ok(filename)
}

// Every existing ancestor remains pinned while the next component is acquired.
pub(crate) fn check_directory(path: &Path, create: bool) -> Result<Vec<File>, ApiError> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(error("destinationUnavailable"));
    }
    let ancestors: Vec<_> = path.ancestors().collect();
    let mut guards = vec![];
    for part in ancestors.into_iter().rev() {
        if part.as_os_str().is_empty() {
            continue;
        }
        match fs::open_object(part, true) {
            Ok(handle) => {
                if !handle.metadata().map_err(io_error)?.is_dir()
                    || fs::is_link(part).map_err(io_error)?
                {
                    return Err(error("destinationUnavailable"));
                }
                guards.push(handle);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !create {
                    break;
                }
                match std::fs::create_dir(part) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(io_error(e)),
                }
                let handle = fs::open_object(part, true).map_err(io_error)?;
                if !handle.metadata().map_err(io_error)?.is_dir()
                    || fs::is_link(part).map_err(io_error)?
                {
                    return Err(error("destinationUnavailable"));
                }
                guards.push(handle);
            }
            Err(e) => return Err(io_error(e)),
        }
    }
    Ok(guards)
}

pub struct Targets {
    journal: Journal,
    root: PathBuf,
    destination: Destination,
    protected: HashSet<FileKey>,
    prefixes: HashMap<PathBuf, String>,
    inspected: HashMap<(String, PathBuf), journal::Signature>,
    written: Mutex<HashSet<PathBuf>>,
    root_anchor: (PathBuf, FileKey),
    /// The directory verified last while planning. Its pins stay open, so the
    /// result holds for the following files of the same directory.
    planned_directory: Option<(PathBuf, Vec<File>)>,
}
/// A converted file that is complete on disk but not yet visible under its
/// final name. Dropping it removes the candidate and its journal record.
pub(crate) struct Staged<'a> {
    journal: &'a Journal,
    path: PathBuf,
    temp: Option<NamedTempFile>,
    operation: Option<journal::Suspended>,
    _directory: Vec<File>,
}
impl Drop for Staged<'_> {
    fn drop(&mut self) {
        // The handle must be closed before the record can be resolved.
        drop(self.temp.take());
        if let Some(operation) = self.operation.take() {
            finish(self.journal.resume(&operation));
        }
    }
}
// The saved intent survives a cleanup failure. Retrying an already committed
// numbered output would create an unintended duplicate.
fn finish(operation: Result<journal::Operation, ApiError>) {
    if let Err(e) = operation.and_then(journal::Operation::finish) {
        eprintln!("Output cleanup pending ({}): {}", e.code, e.message);
    }
}
impl Targets {
    pub fn new(
        root: PathBuf,
        d: Destination,
        protected: &[Source],
        journal: Journal,
    ) -> Result<Self, ApiError> {
        validate_pattern(&d.pattern)?;
        if !matches!(d.collision.as_str(), "skip" | "number" | "overwrite") {
            return Err(error("invalidSelection"));
        }
        let _guards = check_directory(&root, false)?;
        let anchor = root
            .ancestors()
            .find(|p| p.is_dir())
            .ok_or_else(|| error("destinationUnavailable"))?;
        let root_anchor = (
            anchor.to_owned(),
            Stamp::read(anchor).map_err(io_error)?.key,
        );
        let protected_keys = protected.iter().map(|s| file_key(&s.stamp.key)).collect();
        let roots: std::collections::BTreeSet<_> =
            protected.iter().map(|s| s.root.clone()).collect();
        let mut prefixes = HashMap::new();
        if roots.len() > 1 {
            let mut seen = HashSet::new();
            for (i, r) in roots.into_iter().enumerate() {
                let fallback = format!("root_{}", i + 1);
                let raw = r
                    .file_name()
                    .and_then(|s| s.to_str())
                    .filter(|s| valid_component(s))
                    .unwrap_or(&fallback);
                let mut prefix = raw.to_owned();
                let mut n = 1;
                while !seen.insert(prefix.to_lowercase()) {
                    n += 1;
                    prefix = format!("{raw}_{n}");
                }
                prefixes.insert(r, prefix);
            }
        }
        Ok(Self {
            journal,
            root,
            destination: d,
            protected: protected_keys,
            prefixes,
            inspected: HashMap::new(),
            written: Mutex::default(),
            root_anchor,
            planned_directory: None,
        })
    }
    pub fn path(&self, src: &Source, filename: &str) -> Result<PathBuf, ApiError> {
        if !valid_component(filename) {
            return Err(error("invalidPattern"));
        }
        if self.destination.replace_source {
            let ext = Path::new(filename).extension().and_then(|v| v.to_str());
            let expected = if src.item.format == "jpeg" {
                "jpg"
            } else {
                &src.item.format
            };
            if ext != Some(expected) {
                return Err(error("sourceFormatMismatch"));
            }
            return Ok(src.path.clone());
        }
        let mut folder = self.root.clone();
        if self.destination.preserve_tree {
            if let Some(prefix) = self.prefixes.get(&src.root) {
                folder.push(prefix)
            }
            let relative = src
                .path
                .parent()
                .and_then(|p| p.strip_prefix(&src.root).ok())
                .ok_or_else(|| error("destinationUnavailable"))?;
            if relative
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
            {
                return Err(error("destinationUnavailable"));
            }
            folder.push(relative);
        }
        Ok(folder.join(filename))
    }
    pub fn inspect(&mut self, src: &Source, filename: &str) -> Result<bool, ApiError> {
        let path = self.path(src, filename)?;
        let parent = path
            .parent()
            .ok_or_else(|| error("destinationUnavailable"))?;
        if self
            .planned_directory
            .as_ref()
            .is_none_or(|(verified, _)| verified != parent)
        {
            self.planned_directory = None;
            let pins = check_directory(parent, false)?;
            // A missing directory is not pinned and may appear at any time.
            if parent.is_dir() {
                self.planned_directory = Some((parent.to_owned(), pins));
            }
        }
        match Stamp::read(&path) {
            Ok(stamp) => {
                if fs::is_link(&path).map_err(io_error)? {
                    return Err(error("destinationUnavailable"));
                }
                if self.destination.replace_source || self.destination.collision == "overwrite" {
                    self.permit_source(src, &path, &stamp)?;
                    self.inspected.insert(
                        (src.item.id.clone(), path_key(&path)),
                        journal::Signature::inspect(&path, &stamp)?,
                    );
                }
                Ok(true)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_error(e)),
        }
    }
    /// Releases the directory pins held between calls to `inspect`.
    pub(crate) fn end_inspection(&mut self) {
        self.planned_directory = None;
    }
    fn permit_source(&self, src: &Source, path: &Path, stamp: &Stamp) -> Result<(), ApiError> {
        if self.protected.contains(&file_key(&stamp.key))
            && !(self.destination.replace_source
                && same_stamp(&src.stamp, stamp)
                && path_key(&src.path) == path_key(path))
        {
            return Err(error("sourceProtected"));
        }
        Ok(())
    }
    pub fn write(
        &self,
        src: &Source,
        filename: &str,
        bytes: &[u8],
        approved: bool,
    ) -> Result<Option<PathBuf>, ApiError> {
        let staged = self.stage(src, filename, bytes)?;
        self.commit(src, staged, bytes, approved)
    }
    /// Writes and flushes the converted bytes next to their destination.
    pub(crate) fn stage(
        &self,
        src: &Source,
        filename: &str,
        bytes: &[u8],
    ) -> Result<Staged<'_>, ApiError> {
        src.verify()?;
        let path = self.path(src, filename)?;
        let parent = path
            .parent()
            .ok_or_else(|| error("destinationUnavailable"))?;
        let directory = check_directory(parent, true)?;
        if !self.destination.replace_source
            && Stamp::read(&self.root_anchor.0).map_err(io_error)?.key != self.root_anchor.1
        {
            return Err(error("destinationUnavailable"));
        }
        let mut op = self.journal.begin(parent)?;
        let temp = if self.replaces() {
            op.check_pending_replacement(&path).and_then(|()| op.temp())
        } else {
            op.temp()
        };
        let temp = match temp {
            Ok(temp) => temp,
            Err(e) => {
                finish(Ok(op));
                return Err(e);
            }
        };
        let mut staged = Staged {
            journal: &self.journal,
            path,
            temp: Some(temp),
            operation: Some(op.suspend()),
            _directory: directory,
        };
        // The journal is unlocked here: the slow part of a large file must not
        // hold up other workers or a cancel request.
        let temp = staged.temp.as_mut().expect("staged candidate");
        temp.write_all(bytes).map_err(io_error)?;
        temp.as_file().sync_all().map_err(io_error)?;
        Ok(staged)
    }
    fn replaces(&self) -> bool {
        self.destination.replace_source || self.destination.collision == "overwrite"
    }
    /// Publishes a staged file. `None` means an existing file was kept.
    pub(crate) fn commit(
        &self,
        src: &Source,
        mut staged: Staged<'_>,
        bytes: &[u8],
        approved: bool,
    ) -> Result<Option<PathBuf>, ApiError> {
        let path = staged.path.clone();
        let parent = path
            .parent()
            .ok_or_else(|| error("destinationUnavailable"))?;
        let operation = staged.operation.as_ref().expect("staged operation");
        let mut op = self.journal.resume(operation)?;
        staged.operation = None;
        let temp = staged.temp.take().expect("staged candidate");
        let result = (|| {
            let replace = self.replaces();
            if replace {
                op.check_pending_replacement(&path)?;
            }
            #[cfg(windows)]
            let temp = op.seal_temp(temp)?;
            let mut temp = temp;
            src.verify()?;
            let mut written = self.written.lock().unwrap_or_else(|e| e.into_inner());
            let mut dst = path.clone();
            let mut index = 1usize;
            if self.destination.replace_source && !approved {
                return Err(error("approvalRequired"));
            }
            let key = path_key(&path);
            if replace && written.contains(&key) {
                return Err(error("outputConflict"));
            }
            if let Some(expected) = self.inspected.get(&(src.item.id.clone(), key.clone()))
                && replace
            {
                if !approved {
                    return Err(error("approvalRequired"));
                }
                let actual = Stamp::read(&path).map_err(|_| error("targetChanged"))?;
                self.permit_source(src, &path, &actual)?;
                if !expected.metadata_matches(&actual) || fs::is_link(&path).map_err(io_error)? {
                    return Err(error("targetChanged"));
                }
                replace_checked(temp, &path, expected, bytes, &mut op)?;
                written.insert(key);
                return Ok(Some(path.clone()));
            }
            if self.destination.replace_source {
                return Err(error("targetChanged"));
            }
            loop {
                match temp.persist_noclobber(&dst) {
                    Ok(_) => {
                        written.insert(path_key(&dst));
                        return Ok(Some(dst));
                    }
                    Err(e)
                        if e.error.kind() == io::ErrorKind::AlreadyExists
                            || (e.error.kind() == io::ErrorKind::PermissionDenied
                                && std::fs::symlink_metadata(&dst).is_ok()) =>
                    {
                        if self.destination.collision == "skip" {
                            return Ok(None);
                        }
                        if self.destination.collision != "number" {
                            return Err(error("targetChanged"));
                        }
                        temp = e.file;
                        index += 1;
                        let stem = path.file_stem().unwrap_or_default().to_string_lossy();
                        let ext = path.extension().unwrap_or_default().to_string_lossy();
                        let numbered = format!("{stem}_{index}.{ext}");
                        if !valid_component(&numbered) {
                            return Err(error("invalidPattern"));
                        }
                        dst = parent.join(numbered);
                    }
                    Err(e) => return Err(io_error(e.error)),
                }
            }
        })();
        finish(Ok(op));
        result
    }
}

#[cfg(windows)]
fn replace_checked(
    temp: NamedTempFile,
    target: &Path,
    expected: &journal::Signature,
    bytes: &[u8],
    op: &mut journal::Operation,
) -> Result<(), ApiError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        Win32::Storage::FileSystem::{REPLACE_FILE_FLAGS, ReplaceFileW},
        core::PCWSTR,
    };
    fn wide(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(Some(0)).collect()
    }
    let backup = op.artifact("bak");
    // keep clears FILE_ATTRIBUTE_TEMPORARY; retain the candidate if recovery is ambiguous.
    let (file, candidate) = temp.keep().map_err(|e| io_error(e.error))?;
    // ReplaceFileW opens the replacement exclusively, including against our writer.
    drop(file);
    let new_stamp = Stamp::read(&candidate).map_err(io_error)?;
    let replacement = op.replacing(target, expected, &new_stamp, bytes)?;
    let target_wide = wide(target);
    let temp_wide = wide(&candidate);
    let backup_wide = wide(&backup);
    // The replacement and its backup are on the same volume; buffers live past the call.
    let result = unsafe {
        ReplaceFileW(
            PCWSTR(target_wide.as_ptr()),
            PCWSTR(temp_wide.as_ptr()),
            PCWSTR(backup_wide.as_ptr()),
            REPLACE_FILE_FLAGS(0),
            None,
            None,
        )
    };
    match result {
        Ok(()) => {
            if !expected.matches_path(&backup, false) {
                // Another writer won the comparison-to-replace race. Restore the displaced
                // occupant only if our own replacement is still the visible target.
                if replacement.matches_path(target, false) {
                    let displaced = op.artifact("rollback");
                    let displaced_signature = op.record_displaced(&backup)?;
                    let displaced_wide = wide(&displaced);
                    // All three names and their backing buffers are distinct and live here.
                    let restored = unsafe {
                        ReplaceFileW(
                            PCWSTR(target_wide.as_ptr()),
                            PCWSTR(backup_wide.as_ptr()),
                            PCWSTR(displaced_wide.as_ptr()),
                            REPLACE_FILE_FLAGS(0),
                            None,
                            None,
                        )
                    };
                    if restored.is_ok()
                        && replacement.matches_path(&displaced, false)
                        && displaced_signature.matches_path(target, false)
                    {
                        return Err(error("targetChanged"));
                    }
                }
                return Err(ApiError::new(
                    "recoveryRequired",
                    format!(
                        "교체 중 대상 파일이 바뀌었습니다. 이전 파일 위치: {}",
                        fs::display(&backup)
                    ),
                ));
            }
            Ok(())
        }
        Err(err) => {
            let os = std::io::Error::from_raw_os_error(err.code().0 & 0xffff);
            if expected.matches_path(target, false) {
                return Err(io_error(os));
            }
            if !target.try_exists().unwrap_or(true) && expected.restore(&backup, target).is_ok() {
                return Err(io_error(os));
            }
            Err(ApiError::new(
                "recoveryRequired",
                format!(
                    "출력 복구를 확인하세요. 백업 위치: {}",
                    fs::display(&backup)
                ),
            ))
        }
    }
}
#[cfg(not(windows))]
fn replace_checked(
    temp: NamedTempFile,
    target: &Path,
    expected: &journal::Signature,
    bytes: &[u8],
    op: &mut journal::Operation,
) -> Result<(), ApiError> {
    op.replacing(
        target,
        expected,
        &Stamp::from_file(temp.path(), temp.as_file()).map_err(io_error)?,
        bytes,
    )?;
    temp.persist(target)
        .map(drop)
        .map_err(|e| io_error(e.error))
}

pub fn reveal(path: &Path) -> Result<(), ApiError> {
    let _guard = check_directory(path, false)?;
    if !path.is_dir() {
        return Err(error("destinationUnavailable"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let explorer = PathBuf::from(
            std::env::var_os("SystemRoot").ok_or_else(|| error("destinationUnavailable"))?,
        )
        .join("explorer.exe");
        std::process::Command::new(explorer)
            .raw_arg(format!("\"{}\"", fs::display(path)))
            .spawn()
            .map_err(io_error)?;
    }
    Ok(())
}
