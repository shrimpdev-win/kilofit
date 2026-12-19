use super::{ApiError, FileKey, Stamp, check_directory, fs, io_error, valid_component};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self as disk, File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};
use tempfile::{Builder, NamedTempFile};
use uuid::Uuid;

#[derive(Clone, Debug)]
pub struct Journal {
    directory: PathBuf,
    version_unsupported: bool,
}

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: u32,
    operations: Vec<Record>,
}
impl Default for Manifest {
    fn default() -> Self {
        Self {
            version: 1,
            operations: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Record {
    id: String,
    directory: PathBuf,
    directory_id: Option<[u64; 2]>,
    candidate: Option<Object>,
    replacement: Option<Replacement>,
}

#[derive(Serialize, Deserialize)]
struct Replacement {
    name: String,
    before: Signature,
    after: Signature,
    restored: Option<Signature>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub(super) struct Signature {
    id: Option<[u64; 2]>,
    len: u64,
    modified: SystemTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Object {
    id: Option<[u64; 2]>,
    created: Option<SystemTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signature: Option<Signature>,
}

fn identity(s: &Stamp) -> Option<[u64; 2]> {
    match s.key {
        FileKey::Object(volume, id) => Some([volume, id]),
        FileKey::Path(_) => None,
    }
}
impl From<&Stamp> for Signature {
    fn from(s: &Stamp) -> Self {
        Self {
            id: identity(s),
            len: s.len,
            modified: s.modified,
            fingerprint: None,
        }
    }
}
impl Signature {
    pub(super) fn metadata_matches(&self, stamp: &Stamp) -> bool {
        self.len == stamp.len
            && self.modified == stamp.modified
            && self.id.is_none_or(|id| Some(id) == identity(stamp))
    }
    pub(super) fn inspect(path: &Path, stamp: &Stamp) -> Result<Self, ApiError> {
        let parent = path
            .parent()
            .ok_or_else(|| super::error("destinationUnavailable"))?;
        let directory = Stamp::read(parent).map_err(io_error)?;
        Self::capture(path, stamp, identity(&directory).is_none())
    }
    fn capture(path: &Path, expected: &Stamp, weak_directory: bool) -> Result<Self, ApiError> {
        let mut signature = Self::from(expected);
        if weak_directory || signature.id.is_none() {
            let file = regular(path, false, true).map_err(io_error)?;
            let stamp = Stamp::from_file(path, &file).map_err(io_error)?;
            if !signature.metadata_matches(&stamp) {
                return Err(super::error("targetChanged"));
            }
            signature.fingerprint = Some(fingerprint(&file).map_err(io_error)?);
        }
        Ok(signature)
    }
    fn needs_content(&self, weak_directory: bool) -> bool {
        weak_directory || self.id.is_none() || self.fingerprint.is_some()
    }
    fn matches(&self, file: &File, stamp: &Stamp, weak_directory: bool) -> bool {
        self.metadata_matches(stamp)
            && (!self.needs_content(weak_directory)
                || self.fingerprint.as_ref().is_some_and(|expected| {
                    fingerprint(file).is_ok_and(|actual| &actual == expected)
                }))
    }
    pub(super) fn matches_path(&self, path: &Path, weak_directory: bool) -> bool {
        let Ok(file) = regular(path, false, self.needs_content(weak_directory)) else {
            return false;
        };
        Stamp::from_file(path, &file).is_ok_and(|s| self.matches(&file, &s, weak_directory))
    }
    #[cfg(windows)]
    pub(super) fn restore(&self, backup: &Path, target: &Path) -> io::Result<()> {
        restore_missing(backup, target, self.needs_content(false), |f, s| {
            self.matches(f, s, false)
        })
    }
}

fn fingerprint(mut file: &File) -> io::Result<String> {
    file.rewind()?;
    fingerprint_reader(file)
}
fn fingerprint_reader(mut input: impl Read) -> io::Result<String> {
    // FNV-1a 128, stored with its algorithm identifier for journal compatibility.
    let mut hash = 0x6c62272e07bb014262b821756295c58du128;
    let mut buffer = [0u8; 32 * 1024];
    loop {
        let count = match input.read(&mut buffer) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            break;
        }
        for byte in &buffer[..count] {
            hash = (hash ^ u128::from(*byte)).wrapping_mul(0x1000000000000000000013b);
        }
    }
    Ok(format!("fnv1a128:{hash:032x}"))
}
impl Object {
    fn read(file: &File, stamp: &Stamp) -> io::Result<Self> {
        Ok(Self {
            id: identity(stamp),
            created: file.metadata()?.created().ok(),
            signature: identity(stamp).is_none().then(|| stamp.into()),
        })
    }
    fn matches(&self, file: &File, stamp: &Stamp, staged: Option<&Signature>) -> bool {
        if self.id.is_some() && self.id != identity(stamp) {
            return false;
        }
        let created = file.metadata().and_then(|m| m.created()).ok();
        if self.created.is_some() && self.created != created {
            return false;
        }
        if let Some(staged) = staged {
            return staged.matches(file, stamp, false);
        }
        if self.id.is_some() && self.signature.is_none() {
            return true;
        }
        // Windows can tunnel a previous occupant's creation time to a new
        // file. An interrupted, unsealed write is ambiguous even if it has
        // the same birth time. Retain it when the recorded signature differs.
        self.signature.as_ref().is_some_and(|s| {
            s.metadata_matches(stamp)
                && s.fingerprint.as_ref().is_none_or(|expected| {
                    fingerprint(file).is_ok_and(|actual| &actual == expected)
                })
        })
    }
}

fn journal_error(e: impl std::fmt::Display) -> ApiError {
    ApiError::new("recoveryRequired", e.to_string())
}

struct Locked {
    _guards: Vec<File>,
    _lock: File,
    manifest: Manifest,
    path: PathBuf,
}
impl Locked {
    fn save(&self) -> Result<(), ApiError> {
        let dir = self.path.parent().expect("journal path has parent");
        let mut pending = NamedTempFile::new_in(dir).map_err(io_error)?;
        serde_json::to_writer(pending.as_file_mut(), &self.manifest).map_err(journal_error)?;
        pending
            .flush()
            .and_then(|()| pending.as_file().sync_all())
            .map_err(io_error)?;
        pending.persist(&self.path).map_err(|e| io_error(e.error))?;
        #[cfg(unix)]
        File::open(dir)
            .and_then(|f| f.sync_all())
            .map_err(io_error)?;
        Ok(())
    }
}
impl Journal {
    pub fn open(dir: &Path) -> Result<Self, ApiError> {
        let _guards = check_directory(dir, true)?;
        let mut journal = Self {
            directory: dir.canonicalize().map_err(io_error)?,
            version_unsupported: false,
        };
        let mut locked = match journal.lock() {
            Err(e) if e.code == "journalVersionUnsupported" => {
                journal.version_unsupported = true;
                return Ok(journal);
            }
            other => other?,
        };
        let count = locked.manifest.operations.len();
        locked.manifest.operations.retain(|r| !r.recover());
        if count != locked.manifest.operations.len() {
            locked.save()?;
        }
        Ok(journal)
    }
    pub fn is_version_unsupported(&self) -> bool {
        self.version_unsupported
    }
    pub(crate) fn check_version(&self) -> Result<(), ApiError> {
        self.lock().map(drop)
    }
    fn lock(&self) -> Result<Locked, ApiError> {
        // The lock has a stable name and inode. Replacing pending_ops.json never releases it.
        let guards = check_directory(&self.directory, false)?;
        let lock_path = self.directory.join("pending_ops.lock");
        let mut opts = OpenOptions::new();
        opts.create(true).truncate(false).read(true).write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows::Win32::Storage::FileSystem::*;
            opts.share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
        }
        let lock = opts.open(&lock_path).map_err(io_error)?;
        if !lock.metadata().map_err(io_error)?.is_file()
            || fs::is_link(&lock_path).map_err(io_error)?
        {
            return Err(journal_error("출력 복구 잠금이 일반 파일이 아닙니다."));
        }
        lock.lock().map_err(io_error)?;
        let path = self.directory.join("pending_ops.json");
        let manifest = match File::open(&path) {
            Ok(file) => {
                if fs::is_link(&path).map_err(io_error)?
                    || !file.metadata().map_err(io_error)?.is_file()
                {
                    return Err(journal_error("출력 복구 기록이 일반 파일이 아닙니다."));
                }
                let manifest_stamp = Stamp::from_file(&path, &file).map_err(io_error)?;
                let parsed = serde_json::from_reader::<_, serde_json::Value>(file);
                if let Ok(raw) = &parsed
                    && raw
                        .get("version")
                        .and_then(|v| v.as_u64())
                        .is_some_and(|v| v != 1)
                {
                    return Err(ApiError::new(
                        "journalVersionUnsupported",
                        "출력 복구 기록을 만든 버전이 필요합니다.",
                    ));
                }
                match parsed.and_then(serde_json::from_value) {
                    Ok(value) => value,
                    Err(e) if e.is_io() => return Err(journal_error(e)),
                    Err(_) => {
                        // Keep unreadable evidence for manual recovery. No output path can be
                        // trusted until the app has a new independently verified record.
                        let copy = self
                            .directory
                            .join(format!("pending_ops.corrupt-{}.json", Uuid::new_v4()));
                        restore_missing(&path, &copy, false, |_, s| s == &manifest_stamp)
                            .map_err(io_error)?;
                        #[cfg(not(windows))]
                        disk::remove_file(&path).map_err(io_error)?;
                        Manifest::default()
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Manifest::default(),
            Err(e) => return Err(io_error(e)),
        };
        if manifest.version != 1 {
            return Err(journal_error("지원하지 않는 출력 복구 기록 버전입니다."));
        }
        Ok(Locked {
            _guards: guards,
            _lock: lock,
            manifest,
            path,
        })
    }
    pub(super) fn begin(&self, directory: &Path) -> Result<Operation, ApiError> {
        let mut locked = self.lock()?;
        let _guards = check_directory(directory, false)?;
        let directory = directory.canonicalize().map_err(io_error)?;
        let directory_id = identity(&Stamp::read(&directory).map_err(io_error)?);
        let record = Record {
            id: Uuid::new_v4().to_string(),
            directory,
            directory_id,
            candidate: None,
            replacement: None,
        };
        locked.manifest.operations.push(record);
        // The Windows temporary handle unlinks on crash until temp() has
        // durably registered its identity. No empty intent needs a flush.
        #[cfg(not(windows))]
        locked.save()?;
        Ok(Operation(locked))
    }
}

/// An operation whose candidate is registered while the journal is unlocked,
/// so other workers can commit during a long write. The open writing handle
/// keeps every recovery pass, also one in another process, from deleting the
/// candidate: recovery opens it without sharing write access and gives up.
pub(super) struct Suspended {
    id: String,
}
impl Journal {
    pub(super) fn resume(&self, suspended: &Suspended) -> Result<Operation, ApiError> {
        let mut locked = self.lock()?;
        let operations = &mut locked.manifest.operations;
        let index = operations
            .iter()
            .position(|r| r.id == suspended.id)
            .ok_or_else(|| journal_error("출력 작업 기록을 찾을 수 없습니다."))?;
        // The active operation is always the last record.
        let record = operations.remove(index);
        operations.push(record);
        Ok(Operation(locked))
    }
}

// Dropping without finish leaves the durable record for the next launch.
pub(super) struct Operation(Locked);
impl Operation {
    /// Call only after `temp` has made the candidate's identity durable.
    pub(super) fn suspend(self) -> Suspended {
        debug_assert!(self.record().candidate.is_some());
        Suspended {
            id: self.record().id.clone(),
        }
    }
    fn record(&self) -> &Record {
        self.0.manifest.operations.last().expect("active operation")
    }
    fn record_mut(&mut self) -> &mut Record {
        self.0
            .manifest
            .operations
            .last_mut()
            .expect("active operation")
    }
    pub(super) fn artifact(&self, ext: &str) -> PathBuf {
        self.record().artifact(ext)
    }
    pub(super) fn check_pending_replacement(&self, target: &Path) -> Result<(), ApiError> {
        let name = target
            .file_name()
            .ok_or_else(|| super::error("invalidPattern"))?;
        let current = self.record();
        let target = super::path_key(&current.directory.join(name));
        for pending in &self.0.manifest.operations {
            if let Some(repl) = &pending.replacement
                && valid_component(&repl.name)
                && super::path_key(&pending.directory.join(&repl.name)) == target
            {
                return Err(journal_error(
                    "이 파일의 이전 교체 기록과 백업을 먼저 확인하세요.",
                ));
            }
        }
        Ok(())
    }
    fn create_temp(&self) -> io::Result<NamedTempFile> {
        let r = self.record();
        let prefix = format!(".image-batch-{}", r.id);
        let mut builder = Builder::new();
        builder.prefix(&prefix).suffix(".tmp").rand_bytes(0);
        #[cfg(windows)]
        let temp = builder.make_in(&r.directory, |p| {
            use std::os::windows::fs::OpenOptionsExt;
            use windows::Win32::{
                Foundation::{GENERIC_READ, GENERIC_WRITE},
                Storage::FileSystem::{DELETE, FILE_FLAG_DELETE_ON_CLOSE},
            };
            OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .access_mode(GENERIC_READ.0 | GENERIC_WRITE.0 | DELETE.0)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
                .open(p)
        })?;
        #[cfg(not(windows))]
        let temp = builder.tempfile_in(&r.directory)?;
        Ok(temp)
    }
    fn register_temp(&mut self, temp: &NamedTempFile) -> Result<(), ApiError> {
        let stamp = Stamp::from_file(temp.path(), temp.as_file()).map_err(io_error)?;
        self.record_mut().candidate = Some(Object::read(temp.as_file(), &stamp).map_err(io_error)?);
        self.0.save()
    }
    #[cfg(windows)]
    fn prepare_ordinary_temp(&mut self) -> Result<(), ApiError> {
        let id = Uuid::new_v4().to_string();
        let reserved = self
            .record()
            .directory
            .join(format!(".image-batch-{id}.tmp"));
        match disk::symlink_metadata(reserved) {
            Ok(_) => return Err(journal_error("출력 복구 파일 이름이 이미 사용 중입니다.")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(io_error(e)),
        }
        // On this filesystem there is no atomic file creation + journal
        // registration. Record a fresh name before creating it. On a crash in
        // that interval the intent is retained and no unknown file is deleted.
        let record = self.record_mut();
        record.id = id;
        record.candidate = None;
        self.0.save()
    }
    #[cfg(windows)]
    fn ordinary_temp(
        &mut self,
        original: Option<NamedTempFile>,
    ) -> Result<NamedTempFile, ApiError> {
        self.prepare_ordinary_temp()?;
        drop(original);
        let temp = Builder::new()
            .prefix(&format!(".image-batch-{}", self.record().id))
            .suffix(".tmp")
            .rand_bytes(0)
            .make_in(&self.record().directory, |path| {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .open(path)
            })
            .map_err(io_error)?;
        self.register_temp(&temp)?;
        Ok(temp)
    }
    pub(super) fn temp(&mut self) -> Result<NamedTempFile, ApiError> {
        let temp = match self.create_temp() {
            #[cfg(windows)]
            Err(e) if matches!(e.raw_os_error(), Some(1 | 50 | 87)) => {
                return self.ordinary_temp(None);
            }
            result => result.map_err(io_error)?,
        };
        self.register_temp(&temp)?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
            // A process exit before the identity is durable closes the handle and
            // Windows unlinks it. After this transition the journal owns recovery.
            let keep = FILE_DISPOSITION_INFO_EX {
                Flags: FILE_DISPOSITION_FLAG_ON_CLOSE,
            };
            let result = unsafe {
                SetFileInformationByHandle(
                    HANDLE(temp.as_file().as_raw_handle()),
                    FileDispositionInfoEx,
                    (&raw const keep).cast(),
                    size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
                )
            };
            self.after_disposition(
                temp,
                result.map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xffff)),
            )
        }
        #[cfg(not(windows))]
        Ok(temp)
    }
    #[cfg(windows)]
    fn after_disposition(
        &mut self,
        temp: NamedTempFile,
        result: io::Result<()>,
    ) -> Result<NamedTempFile, ApiError> {
        match result {
            Ok(()) => Ok(temp),
            Err(e) if matches!(e.raw_os_error(), Some(1 | 50 | 87)) => {
                self.ordinary_temp(Some(temp))
            }
            Err(e) => Err(io_error(e)),
        }
    }
    #[cfg(windows)]
    pub(super) fn seal_temp(&mut self, temp: NamedTempFile) -> Result<NamedTempFile, ApiError> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
        if self.record().directory_id.is_some()
            && self
                .record()
                .candidate
                .as_ref()
                .is_some_and(|c| c.id.is_some())
        {
            return Ok(temp);
        }
        // A read-only handle pins the same bytes while the final writing
        // handle closes and Windows publishes the file's modification time.
        let reader = match unsafe {
            ReOpenFile(
                HANDLE(temp.as_file().as_raw_handle()),
                FILE_READ_ATTRIBUTES.0 | FILE_READ_DATA.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_FLAGS_AND_ATTRIBUTES(0),
            )
        } {
            Ok(h) => unsafe { File::from_raw_handle(h.0) },
            // Some redirectors cannot reopen a handle. Keep the last known
            // signature; a crash before commit then requires manual recovery.
            Err(e) if matches!(e.code().0 & 0xffff, 1 | 50 | 87) => return Ok(temp),
            Err(e) => return Err(io_error(io::Error::from_raw_os_error(e.code().0 & 0xffff))),
        };
        let (writer, path) = temp.into_parts();
        drop(writer);
        let temp = NamedTempFile::from_parts(reader, path);
        let stamp = Stamp::from_file(temp.path(), temp.as_file()).map_err(io_error)?;
        let mut sealed = Signature::from(&stamp);
        sealed.fingerprint = Some(fingerprint(temp.as_file()).map_err(io_error)?);
        let mut candidate = Object::read(temp.as_file(), &stamp).map_err(io_error)?;
        candidate.signature = Some(sealed);
        self.record_mut().candidate = Some(candidate);
        self.0.save()?;
        Ok(temp)
    }
    pub(super) fn replacing(
        &mut self,
        target: &Path,
        before: &Signature,
        after: &Stamp,
        bytes: &[u8],
    ) -> Result<Signature, ApiError> {
        let name = target
            .file_name()
            .and_then(|p| p.to_str())
            .filter(|p| valid_component(p))
            .ok_or_else(|| journal_error("복구 기록에 출력 파일 이름을 저장할 수 없습니다."))?;
        for ext in ["bak", "rollback"] {
            if disk::symlink_metadata(self.artifact(ext)).is_ok() {
                return Err(journal_error("출력 복구 파일 이름이 이미 사용 중입니다."));
            }
        }
        let weak_directory = self.record().directory_id.is_none();
        if !before.matches_path(target, weak_directory) {
            return Err(super::error("targetChanged"));
        }
        let after = Signature::capture(&self.artifact("tmp"), after, weak_directory)?;
        if let Some(digest) = &after.fingerprint
            && &fingerprint_reader(bytes).map_err(io_error)? != digest
        {
            return Err(super::error("targetChanged"));
        }
        self.record_mut().replacement = Some(Replacement {
            name: name.to_owned(),
            before: before.clone(),
            after: after.clone(),
            restored: None,
        });
        self.0.save()?;
        Ok(after)
    }
    #[cfg(windows)]
    pub(super) fn record_displaced(&mut self, backup: &Path) -> Result<Signature, ApiError> {
        let restored = Stamp::read(backup).map_err(io_error)?;
        let restored = Signature::capture(backup, &restored, self.record().directory_id.is_none())?;
        self.record_mut()
            .replacement
            .as_mut()
            .expect("active replacement")
            .restored = Some(restored.clone());
        self.0.save()?;
        Ok(restored)
    }
    pub(super) fn finish(mut self) -> Result<(), ApiError> {
        if !self.record().recover() {
            return Err(journal_error("출력 정리를 다시 시도해야 합니다."));
        }
        let record = self.0.manifest.operations.pop().expect("active operation");
        if record.replacement.is_none() && self.0.manifest.operations.is_empty() {
            // There is no backup to retain and the staged name is gone. If
            // this unlink is lost on crash, open() can replay the stale intent.
            match disk::remove_file(&self.0.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(io_error(e)),
                _ => {}
            }
        } else {
            self.0.save()?;
        }
        Ok(())
    }
}

// Only a positive NotFound proves absence. Permission and sharing errors must be retried.
fn absent(path: &Path) -> bool {
    disk::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
}
fn regular(path: &Path, delete_access: bool, read_content: bool) -> io::Result<File> {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::*;
        OpenOptions::new()
            .access_mode(
                FILE_READ_ATTRIBUTES.0
                    | if delete_access { DELETE.0 } else { 0 }
                    | if read_content { FILE_READ_DATA.0 } else { 0 },
            )
            .share_mode(FILE_SHARE_READ.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(path)?
    };
    #[cfg(not(windows))]
    let file = {
        let _ = (delete_access, read_content);
        fs::open_object(path, true)?
    };
    if !file.metadata()?.is_file() || fs::is_link(path)? {
        return Err(io::Error::other("unexpected recovery object"));
    }
    Ok(file)
}
// Claim the target name without replacing any concurrent user's file.
pub(super) fn restore_missing(
    backup: &Path,
    target: &Path,
    read_content: bool,
    expected: impl FnOnce(&File, &Stamp) -> bool,
) -> io::Result<()> {
    let file = regular(backup, true, read_content)?;
    if !expected(&file, &Stamp::from_file(backup, &file)?) {
        return Err(io::Error::other("recovery file identity changed"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
        use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
        let to: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        let size = size_of::<FILE_RENAME_INFO>() + size_of_val(to.as_slice());
        let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
        let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        // A zeroed, pointer-aligned FILE_RENAME_INFO has ReplaceIfExists=false. Its
        // flexible tail has space for the entire UTF-16 name plus the terminator.
        unsafe {
            (*info).FileNameLength = ((to.len() - 1) * 2) as u32;
            std::ptr::copy_nonoverlapping(
                to.as_ptr(),
                (&raw mut (*info).FileName).cast(),
                to.len(),
            );
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileRenameInfo,
                info.cast(),
                size as u32,
            )?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    disk::hard_link(backup, target)
}
impl Record {
    fn artifact(&self, ext: &str) -> PathBuf {
        self.directory
            .join(format!(".image-batch-{}.{}", self.id, ext))
    }
    fn recover(&self) -> bool {
        if !Uuid::parse_str(&self.id).is_ok_and(|uuid| uuid.to_string() == self.id) {
            return false;
        }
        let Ok(_guards) = check_directory(&self.directory, false) else {
            return false;
        };
        let Ok(directory) = Stamp::read(&self.directory) else {
            return false;
        };
        let directory_matches = match self.directory_id {
            Some(id) => identity(&directory) == Some(id),
            None => self
                .directory
                .canonicalize()
                .is_ok_and(|current| super::path_key(&current) == super::path_key(&self.directory)),
        };
        if !directory_matches {
            return false;
        }
        let temp = self.artifact("tmp");
        let backup = self.artifact("bak");
        let rollback = self.artifact("rollback");
        if let Some(repl) = &self.replacement {
            let weak_directory = self.directory_id.is_none();
            let read_content = [&repl.before, &repl.after]
                .into_iter()
                .chain(repl.restored.as_ref())
                .any(|s| s.needs_content(weak_directory));
            if !valid_component(&repl.name) {
                return false;
            }
            let target = self.directory.join(&repl.name);
            if [temp.as_path(), backup.as_path(), rollback.as_path()].contains(&target.as_path()) {
                return false;
            }
            if absent(&target) {
                // No-clobber restoration. A racing name acquisition leaves the backup intact.
                let _ = restore_missing(&backup, &target, read_content, |f, s| {
                    repl.before.matches(f, s, weak_directory)
                        || repl
                            .restored
                            .as_ref()
                            .is_some_and(|r| r.matches(f, s, weak_directory))
                });
            }
            let Ok(visible) = regular(&target, false, read_content) else {
                return false;
            };
            let Ok(stamp) = Stamp::from_file(&target, &visible) else {
                return false;
            };
            if !repl.before.matches(&visible, &stamp, weak_directory)
                && !repl.after.matches(&visible, &stamp, weak_directory)
                && !repl
                    .restored
                    .as_ref()
                    .is_some_and(|s| s.matches(&visible, &stamp, weak_directory))
            {
                return false;
            }
            // Keep the verified target pinned while removing the redundant recovery copy.
            if !remove_matching(&backup, read_content, |f, s| {
                repl.before.matches(f, s, weak_directory)
            }) {
                return false;
            }
            if !remove_matching(&rollback, read_content, |f, s| {
                repl.after.matches(f, s, weak_directory)
            }) {
                return false;
            }
        }
        let read_temp = self.candidate.as_ref().is_some_and(|c| {
            c.id.is_none()
                || c.signature
                    .as_ref()
                    .is_some_and(|s| s.fingerprint.is_some())
        }) || self
            .replacement
            .as_ref()
            .is_some_and(|r| r.after.fingerprint.is_some());
        remove_matching(&temp, read_temp, |f, s| {
            let staged = self.replacement.as_ref().map(|r| &r.after);
            self.candidate
                .as_ref()
                .is_some_and(|c| c.matches(f, s, staged))
        })
    }
}
fn remove_matching(
    path: &Path,
    read_content: bool,
    predicate: impl FnOnce(&File, &Stamp) -> bool,
) -> bool {
    if absent(path) {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{Foundation::HANDLE, Storage::FileSystem::*};
        // Bind deletion to the verified object, even if another process races its name.
        let Ok(file) = regular(path, true, read_content) else {
            return false;
        };
        let Ok(stamp) = Stamp::from_file(path, &file) else {
            return false;
        };
        if !predicate(&file, &stamp) {
            return false;
        }
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        // The structure and handle are live until the call returns.
        unsafe {
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileDispositionInfo,
                (&raw const disposition).cast(),
                size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        }
        .is_ok()
    }
    #[cfg(not(windows))]
    {
        let Ok(file) = regular(path, true, read_content) else {
            return false;
        };
        let Ok(stamp) = Stamp::from_file(path, &file) else {
            return false;
        };
        predicate(&file, &stamp)
            && Stamp::read(path).ok() == Some(stamp)
            && disk::remove_file(path).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        process::{Command, Stdio},
        sync::mpsc,
        time::{Duration, Instant},
    };

    fn abandon_replacement(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let journal = Journal::open(dir).unwrap();
        let mut op = journal.begin(dir).unwrap();
        let target = dir.join("photo.png");
        disk::write(&target, b"original").unwrap();
        let before = Stamp::read(&target).unwrap();
        let mut temp = op.temp().unwrap();
        temp.write_all(b"replacement").unwrap();
        let (file, candidate) = temp.keep().unwrap();
        drop(file);
        op.replacing(
            &target,
            &Signature::inspect(&target, &before).unwrap(),
            &Stamp::read(&candidate).unwrap(),
            b"replacement",
        )
        .unwrap();
        let backup = op.artifact("bak");
        disk::rename(&target, &backup).unwrap();
        (target, candidate, backup)
    }

    #[test]
    fn path_backed_replacement_records_both_fingerprints_and_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        op.record_mut().directory_id = None;
        let path_stamp = |p: &Path| {
            let mut stamp = Stamp::read(p).unwrap();
            stamp.key = FileKey::Path(p.canonicalize().unwrap());
            stamp
        };
        let target = dir.path().join("photo.png");
        disk::write(&target, b"original").unwrap();
        let before = Signature::inspect(&target, &path_stamp(&target)).unwrap();
        let mut temp = op.temp().unwrap();
        temp.write_all(b"candidate").unwrap();
        let (file, candidate) = temp.keep().unwrap();
        drop(file);
        op.replacing(&target, &before, &path_stamp(&candidate), b"candidate")
            .unwrap();
        let snapshot: Manifest = serde_json::from_reader(File::open(&op.0.path).unwrap()).unwrap();
        let repl = snapshot
            .operations
            .last()
            .unwrap()
            .replacement
            .as_ref()
            .unwrap();
        assert_eq!(
            repl.before.fingerprint.as_deref(),
            Some("fnv1a128:46700cfa2d659b1bdd7f68c3795b5a32")
        );
        assert_eq!(
            repl.after.fingerprint.as_deref(),
            Some("fnv1a128:19d6051c4a0626a460132390df0e989a")
        );
        let backup = op.artifact("bak");
        disk::rename(&target, &backup).unwrap();
        disk::rename(&candidate, &target).unwrap();
        op.finish().unwrap();
        assert_eq!(disk::read(target).unwrap(), b"candidate");
        assert!(!backup.exists());
        assert!(journal.lock().unwrap().manifest.operations.is_empty());
    }

    #[test]
    fn restores_only_missing_target_and_removes_verified_redundant_copies() {
        let dir = tempfile::tempdir().unwrap();
        let (target, candidate, backup) = abandon_replacement(dir.path());
        Journal::open(dir.path()).unwrap();
        assert_eq!(disk::read(target).unwrap(), b"original");
        assert!(!backup.exists());
        assert!(!candidate.exists());
        let (target, candidate, backup) = abandon_replacement(dir.path());
        disk::rename(candidate, &target).unwrap();
        Journal::open(dir.path()).unwrap();
        assert_eq!(disk::read(target).unwrap(), b"replacement");
        assert!(!backup.exists());
    }

    #[test]
    fn unexpected_target_keeps_sole_backup_and_candidate_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let (target, candidate, backup) = abandon_replacement(dir.path());
        disk::write(&target, b"different document").unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        assert_eq!(disk::read(target).unwrap(), b"different document");
        assert_eq!(disk::read(backup).unwrap(), b"original");
        assert_eq!(disk::read(candidate).unwrap(), b"replacement");
        assert_eq!(journal.lock().unwrap().manifest.operations.len(), 1);
    }

    #[test]
    fn swapped_candidate_and_untracked_lookalike_survive_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        let temp = op.temp().unwrap();
        let (file, path) = temp.keep().unwrap();
        drop(file);
        drop(op);
        disk::rename(&path, dir.path().join("moved")).unwrap();
        disk::write(&path, b"foreign").unwrap();
        let lookalike = dir
            .path()
            .join(format!(".image-batch-{}.tmp", Uuid::new_v4()));
        disk::write(&lookalike, b"other").unwrap();
        Journal::open(dir.path()).unwrap();
        assert_eq!(disk::read(path).unwrap(), b"foreign");
        assert_eq!(disk::read(lookalike).unwrap(), b"other");
    }

    #[test]
    fn malformed_record_cannot_escape_the_recorded_directory() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        let temp = op.temp().unwrap();
        let (file, path) = temp.keep().unwrap();
        drop(file);
        op.record_mut().id = "../untrusted".into();
        op.0.save().unwrap();
        drop(op);
        Journal::open(dir.path()).unwrap();
        assert!(path.exists());
    }

    #[cfg(windows)]
    #[test]
    fn fallback_reservation_survives_crash_without_claiming_unknown_file() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        let original = op.create_temp().unwrap();
        op.register_temp(&original).unwrap();
        op.prepare_ordinary_temp().unwrap();
        let reserved = op.artifact("tmp");
        assert_ne!(original.path(), reserved);
        assert!(!reserved.exists());
        let snapshot: Manifest = serde_json::from_reader(File::open(&op.0.path).unwrap()).unwrap();
        assert_eq!(snapshot.operations[0].artifact("tmp"), reserved);
        assert!(snapshot.operations[0].candidate.is_none());
        disk::write(&reserved, b"other occupant").unwrap();
        drop(original);
        drop(op);
        let journal = Journal::open(dir.path()).unwrap();
        assert_eq!(disk::read(&reserved).unwrap(), b"other occupant");
        assert_eq!(journal.lock().unwrap().manifest.operations.len(), 1);
        disk::remove_file(&reserved).unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        assert!(journal.lock().unwrap().manifest.operations.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn attribute_handle_can_publish_after_the_last_writer_closes() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        let mut temp = op.temp().unwrap();
        temp.write_all(b"sealed").unwrap();
        temp.as_file().sync_all().unwrap();
        op.record_mut().candidate.as_mut().unwrap().id = None;
        let temp = op.seal_temp(temp).unwrap();
        assert_eq!(temp.as_file().metadata().unwrap().len(), 6);
        let target = dir.path().join("sealed.png");
        drop(temp.persist_noclobber(&target).unwrap());
        op.finish().unwrap();
        assert_eq!(disk::read(target).unwrap(), b"sealed");
    }

    #[cfg(windows)]
    #[test]
    fn unsupported_extended_disposition_uses_a_persistable_ordinary_file() {
        for code in [1, 50, 87] {
            let dir = tempfile::tempdir().unwrap();
            let journal = Journal::open(dir.path()).unwrap();
            let mut op = journal.begin(dir.path()).unwrap();
            let original = op.create_temp().unwrap();
            op.register_temp(&original).unwrap();
            let mut temp = op
                .after_disposition(original, Err(io::Error::from_raw_os_error(code)))
                .unwrap();
            temp.write_all(b"portable").unwrap();
            let target = dir.path().join("saved.png");
            drop(temp.persist_noclobber(&target).unwrap());
            op.finish().unwrap();
            assert_eq!(disk::read(target).unwrap(), b"portable");
            assert!(journal.lock().unwrap().manifest.operations.is_empty());
        }
    }

    #[test]
    fn corrupted_journal_is_preserved_and_future_journal_stays_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join("pending_ops.json");
        disk::write(&manifest, b"{broken").unwrap();
        let j = Journal::open(dir.path()).unwrap();
        assert!(disk::read_dir(dir.path()).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("pending_ops.corrupt-")
                && disk::read(entry.path()).unwrap() == b"{broken"
        }));
        j.begin(dir.path()).unwrap().finish().unwrap();
        let future = br#"{"version":42,"unfamiliar":"format"}"#;
        disk::write(&manifest, future).unwrap();
        let j = Journal::open(dir.path()).unwrap();
        assert!(j.is_version_unsupported());
        assert!(j.begin(dir.path()).is_err());
        assert_eq!(disk::read(manifest).unwrap(), future);
    }

    #[cfg(windows)]
    #[test]
    fn suspended_writers_commit_in_any_order_and_survive_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let stage = |bytes: &[u8]| {
            let mut op = journal.begin(dir.path()).unwrap();
            let mut temp = op.temp().unwrap();
            let suspended = op.suspend();
            temp.write_all(bytes).unwrap();
            (suspended, temp)
        };
        let (first, first_temp) = stage(b"first");
        let (second, second_temp) = stage(b"second");
        // Another instance starting now must leave both live candidates alone.
        Journal::open(dir.path()).unwrap();
        assert!(first_temp.path().exists() && second_temp.path().exists());
        assert_eq!(journal.lock().unwrap().manifest.operations.len(), 2);
        for (suspended, temp, name) in [
            (first, first_temp, "first"),
            (second, second_temp, "second"),
        ] {
            let mut op = journal.resume(&suspended).unwrap();
            let temp = op.seal_temp(temp).unwrap();
            let target = dir.path().join(name);
            drop(temp.persist_noclobber(&target).unwrap());
            op.finish().unwrap();
            assert_eq!(disk::read(target).unwrap(), name.as_bytes());
            assert!(journal.resume(&suspended).is_err());
        }
        assert!(!dir.path().join("pending_ops.json").exists());
    }

    #[test]
    fn an_abandoned_suspended_candidate_is_recovered_at_the_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let journal = Journal::open(dir.path()).unwrap();
        let mut op = journal.begin(dir.path()).unwrap();
        let temp = op.temp().unwrap();
        op.suspend();
        // A crash closes the handle but leaves the registered file behind.
        let (file, path) = temp.keep().unwrap();
        drop(file);
        assert!(path.exists());
        let journal = Journal::open(dir.path()).unwrap();
        assert!(!path.exists());
        assert!(journal.lock().unwrap().manifest.operations.is_empty());
    }

    #[test]
    fn crash_writer_child() {
        let Some(dir) = std::env::var_os("IMAGE_BATCH_TEST_CRASH_WRITER") else {
            return;
        };
        let dir = PathBuf::from(dir);
        let journal = Journal::open(&dir).unwrap();
        let mut op = journal.begin(&dir).unwrap();
        let mut temp = if std::env::var_os("IMAGE_BATCH_TEST_BEFORE_ID").is_some() {
            op.create_temp().unwrap()
        } else {
            op.temp().unwrap()
        };
        temp.write_all(b"partial").unwrap();
        disk::write(dir.join("ready"), temp.path().to_str().unwrap()).unwrap();
        loop {
            std::thread::park();
        }
    }

    #[test]
    fn another_process_waits_for_live_writer_then_cleans_after_forced_termination() {
        kill_writer(false);
    }
    #[cfg(windows)]
    #[test]
    fn process_killed_before_candidate_registration_leaves_no_unidentified_temp() {
        kill_writer(true);
    }
    fn kill_writer(before_identity: bool) {
        let dir = tempfile::tempdir().unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        if before_identity {
            command.env("IMAGE_BATCH_TEST_BEFORE_ID", "1");
        }
        let mut child = command
            .args(["--exact", "output::journal::tests::crash_writer_child"])
            .env("IMAGE_BATCH_TEST_CRASH_WRITER", dir.path())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let ready = dir.path().join("ready");
        let deadline = Instant::now() + Duration::from_secs(60);
        let temp = loop {
            if let Ok(path) = disk::read_to_string(&ready)
                && !path.is_empty()
            {
                break PathBuf::from(path);
            }
            if Instant::now() > deadline || child.try_wait().unwrap().is_some() {
                let _ = child.kill();
                let _ = child.wait();
                panic!("writer did not reach its crash checkpoint");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let (done, result) = mpsc::channel();
        std::thread::scope(|s| {
            s.spawn(|| {
                done.send(Journal::open(dir.path())).unwrap();
            });
            let before_kill = result.recv_timeout(Duration::from_millis(150));
            let exists = temp.exists();
            child.kill().unwrap();
            child.wait().unwrap();
            assert!(matches!(before_kill, Err(mpsc::RecvTimeoutError::Timeout)));
            assert!(exists);
            result
                .recv_timeout(Duration::from_secs(30))
                .unwrap()
                .unwrap();
        });
        assert!(!temp.exists());
    }
}
