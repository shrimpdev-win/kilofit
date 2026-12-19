use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum FileKey {
    Object(u64, u64),
    Path(PathBuf),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stamp {
    pub key: FileKey,
    pub len: u64,
    pub modified: SystemTime,
}

impl Stamp {
    pub fn from_file(path: &Path, file: &File) -> io::Result<Self> {
        let meta = file.metadata()?;
        let key = match object_id(file)? {
            Some((volume, id)) => FileKey::Object(volume, id),
            None => FileKey::Path(path.canonicalize()?),
        };
        Ok(Self {
            key,
            len: meta.len(),
            modified: meta.modified()?,
        })
    }
    pub fn read(path: &Path) -> io::Result<Self> {
        Self::from_file(path, &open_object(path, false)?)
    }
}

#[cfg(windows)]
fn object_id(file: &File) -> io::Result<Option<(u64, u64)>> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle},
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The handle stays open for the entire query; info is initialized writable storage.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }?;
    let id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((id != 0).then_some((u64::from(info.dwVolumeSerialNumber), id)))
}

#[cfg(unix)]
fn object_id(file: &File) -> io::Result<Option<(u64, u64)>> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    Ok(Some((m.dev(), m.ino())))
}

// Pinning a directory denies rename/delete while entries beneath it are written.
pub fn open_object(path: &Path, pin: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::*;
        let sharing =
            FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | if pin { 0 } else { FILE_SHARE_DELETE.0 };
        opts.access_mode(FILE_READ_ATTRIBUTES.0)
            .share_mode(sharing)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0);
    }
    #[cfg(not(windows))]
    let _ = pin;
    opts.open(path)
}

pub fn is_link(path: &Path) -> io::Result<bool> {
    let meta = std::fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::*,
            System::SystemServices::{IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK},
        };
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0 {
            return Ok(false);
        }
        let file = open_object(path, false)?;
        let mut tag = FILE_ATTRIBUTE_TAG_INFO::default();
        // OPEN_REPARSE_POINT inspects the entry itself and does not hydrate cloud files.
        unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FileAttributeTagInfo,
                (&raw mut tag).cast(),
                size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        }?;
        Ok(matches!(
            tag.ReparseTag,
            IO_REPARSE_TAG_MOUNT_POINT | IO_REPARSE_TAG_SYMLINK
        ))
    }
    #[cfg(not(windows))]
    Ok(meta.file_type().is_symlink())
}

pub fn display(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned()
    }
}
