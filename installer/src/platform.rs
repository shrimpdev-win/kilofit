use std::{
    env,
    ffi::{c_void, OsStr},
    fs::{self, File, OpenOptions},
    io,
    mem::ManuallyDrop,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
    process::Command,
    thread,
    time::Duration,
};
use windows::{
    core::{w, Interface, GUID, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, POINT, PROPERTYKEY},
        Globalization::GetUserDefaultUILanguage,
        Graphics::{
            Dwm::{
                DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE,
                DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            },
            Gdi::{
                GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO,
                MONITOR_DEFAULTTONEAREST,
            },
        },
        Security::{
            Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG},
            GetTokenInformation, IsWellKnownSid, TokenElevation, TokenIntegrityLevel,
            WinMediumLabelSid, TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
        },
        Storage::FileSystem::{GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT},
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
                StructuredStorage::PROPVARIANT, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
                STGM_READ,
            },
            LibraryLoader::{
                SetDefaultDllDirectories, SetDllDirectoryW, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            },
            Threading::{
                GetCurrentProcess, OpenProcess, OpenProcessToken, WaitForSingleObject,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            },
            Variant::VT_LPWSTR,
        },
        UI::{
            HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI},
            Shell::{
                FOLDERID_Desktop, FOLDERID_LocalAppData, FOLDERID_Programs, FOLDERID_Windows,
                IShellLinkW, PropertiesSystem::IPropertyStore, SHGetKnownFolderPath, ShellLink,
                KF_FLAG_DEFAULT, SLGP_RAWPATH,
            },
            WindowsAndMessaging::{
                GetCursorPos, GetShellWindow, GetWindowThreadProcessId, MessageBoxW, MB_ICONERROR,
                MB_OK,
            },
        },
    },
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandleEx(file: HANDLE, class: i32, data: *mut c_void, size: u32) -> i32;
    fn SetFileInformationByHandle(file: HANDLE, class: i32, data: *const c_void, size: u32) -> i32;
}

const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_LIST_DIRECTORY: u32 = 1;
const DELETE: u32 = 0x10000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_SHARE_READ: u32 = 1;
const FILE_SHARE_WRITE: u32 = 2;
const FILE_SHARE_DELETE: u32 = 4;

pub const PRODUCT_NAME: &str = "KiloFit";
pub const MAIN_EXE: &str = "image-batch.exe";
pub const SHORTCUT_FILE: &str = "KiloFit.lnk";
pub const APP_USER_MODEL_ID: &str = "win.shrimpdev.kilofit";

const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\KiloFit";
const INSTALL_KEY: &str = r"Software\shrimpdev\KiloFit";
const THEME_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

fn unsafe_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "untrusted setup path")
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn clear_webview_environment() {
    // Strip all WEBVIEW2_* env vars before spawning any threads or WebView2 host processes.
    for (key, _) in env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("WEBVIEW2_")
        {
            env::remove_var(key);
        }
    }
}

pub fn harden_dll_search() -> io::Result<()> {
    // SAFETY: Process-wide hardening called once at process startup before threads exist.
    unsafe {
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS)
            .map_err(|_| io::Error::last_os_error())?;
        SetDllDirectoryW(w!("")).map_err(|_| io::Error::last_os_error())?;
    }
    Ok(())
}

fn hkcu() -> RegKey {
    RegKey::predef(HKEY_CURRENT_USER)
}

fn read_hkcu_string(key: &str, name: Option<&str>) -> Option<String> {
    hkcu()
        .open_subkey(key)
        .ok()?
        .get_value(name.unwrap_or(""))
        .ok()
}

fn read_hkcu_dword(key: &str, name: &str) -> Option<u32> {
    hkcu().open_subkey(key).ok()?.get_value(name).ok()
}

pub fn elevated() -> io::Result<bool> {
    let mut token = HANDLE::default();
    let mut elevation = TOKEN_ELEVATION::default();
    let mut len = 0;
    // SAFETY: Queries current process token and always closes handle.
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let result = GetTokenInformation(
            token,
            TokenElevation,
            Some((&raw mut elevation).cast()),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        );
        let _ = CloseHandle(token);
        result?;
    }
    Ok(elevation.TokenIsElevated != 0)
}

#[repr(C)]
#[derive(Default, PartialEq, Eq, Clone, Copy)]
struct FileId {
    volume: u64,
    id: [u8; 16],
}

impl FileId {
    fn read(file: &File, directory: bool) -> io::Result<Self> {
        let meta = file.metadata()?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
            || (directory && !meta.is_dir())
            || (!directory && !meta.is_file())
        {
            return Err(unsafe_path());
        }
        const FILE_ID_INFO: i32 = 18;
        let mut id = Self::default();
        // SAFETY: FILE_ID_INFO writes a 64-bit volume serial + 128-bit file ID into `id`.
        if unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FILE_ID_INFO,
                (&raw mut id).cast(),
                size_of::<Self>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(id)
    }

    fn check(self, file: &File, directory: bool) -> io::Result<()> {
        if self != Self::read(file, directory)? {
            return Err(unsafe_path());
        }
        Ok(())
    }
}

fn delete_by_handle(file: &File) -> io::Result<()> {
    const FILE_DISPOSITION_INFO: i32 = 4;
    let delete = 1u8;
    // SAFETY: FILE_DISPOSITION_INFO contains a single BOOLEAN byte.
    if unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FILE_DISPOSITION_INFO,
            (&raw const delete).cast(),
            size_of_val(&delete) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn random_bytes(buf: &mut [u8]) -> io::Result<()> {
    // SAFETY: BCryptGenRandom fills `buf` using the OS preferred CSPRNG.
    unsafe {
        BCryptGenRandom(None, buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
            .ok()
            .map_err(|e| io::Error::other(e.to_string()))
    }
}

struct PinnedDir {
    path: PathBuf,
    handle: File,
    id: FileId,
}

impl PinnedDir {
    fn open(path: &Path, access: u32, share: u32) -> io::Result<File> {
        OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES | access)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | share)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }

    fn pin(path: PathBuf, owned: bool) -> io::Result<Self> {
        let access = if owned { DELETE } else { FILE_LIST_DIRECTORY };
        let handle = Self::open(&path, access, 0)?;
        let id = FileId::read(&handle, true)?;
        Ok(Self { path, handle, id })
    }

    fn check(&self) -> io::Result<()> {
        let current = Self::open(&self.path, 0, FILE_SHARE_DELETE)?;
        self.id.check(&current, true)
    }

    fn ancestors(root: &Path) -> io::Result<Vec<Self>> {
        let mut parts = root.components();
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err(unsafe_path());
        };
        if !matches!(prefix.kind(), Prefix::Disk(_)) || parts.next() != Some(Component::RootDir) {
            return Err(unsafe_path());
        }
        let mut path = PathBuf::from(prefix.as_os_str());
        path.push(r"\");
        let mut pins = vec![Self::pin(path.clone(), false)?];
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(unsafe_path());
            };
            path.push(name);
            pins.push(Self::pin(path.clone(), false)?);
        }
        Ok(pins)
    }
}

pub struct TempDir {
    ancestors: Vec<PinnedDir>,
    dir: PinnedDir,
    payload: Option<FileId>,
    cleanup: bool,
}

impl TempDir {
    pub fn webview() -> io::Result<Self> {
        Self::create(user_temp_root()?, "KiloFitSetup-wv2")
    }

    pub fn staging() -> io::Result<Self> {
        Self::create(user_temp_root()?, "KiloFitSetup")
    }

    fn create(root: PathBuf, prefix: &str) -> io::Result<Self> {
        let ancestors = PinnedDir::ancestors(&root)?;
        for _ in 0..8 {
            let mut random = [0u8; 16];
            random_bytes(&mut random)?;
            let path = root.join(format!("{prefix}-{:032x}", u128::from_ne_bytes(random)));
            match fs::create_dir(&path) {
                Ok(()) => {
                    let dir = PinnedDir::pin(path, true)?;
                    return Ok(Self {
                        ancestors,
                        dir,
                        payload: None,
                        cleanup: true,
                    });
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(io::ErrorKind::AlreadyExists.into())
    }

    pub fn path(&self) -> &Path {
        &self.dir.path
    }

    pub fn payload_path(&self) -> PathBuf {
        self.path().join("kilofit-nsis-payload.exe")
    }

    fn check_dirs(&self) -> io::Result<()> {
        for parent in &self.ancestors {
            parent.check()?;
        }
        self.dir.check()
    }

    pub fn create_payload(&mut self) -> io::Result<File> {
        self.cleanup = false;
        self.check_dirs()?;
        let writer = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.payload_path())?;
        self.payload = Some(FileId::read(&writer, false)?);
        self.cleanup = true;
        Ok(writer)
    }

    fn checked_payload(&self, deleting: bool) -> io::Result<File> {
        let mut opts = OpenOptions::new();
        if deleting {
            opts.access_mode(FILE_READ_ATTRIBUTES | DELETE);
        } else {
            opts.read(true);
        }
        let file = opts
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.payload_path())?;
        self.payload.ok_or_else(unsafe_path)?.check(&file, false)?;
        Ok(file)
    }

    pub fn lock_payload(&mut self) -> io::Result<File> {
        self.cleanup = false;
        self.check_dirs()?;
        let file = self.checked_payload(false)?;
        self.cleanup = true;
        Ok(file)
    }

    fn remove_profile_contents(&self) -> io::Result<()> {
        for entry in fs::read_dir(self.path())? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                return Err(unsafe_path());
            }
            if meta.is_dir() {
                fs::remove_dir_all(entry.path())?;
            } else {
                fs::remove_file(entry.path())?;
            }
        }
        Ok(())
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        if !self.cleanup {
            return;
        }
        for _ in 0..80 {
            if self.check_dirs().is_err() {
                return;
            }
            if self.payload.is_some() {
                let Ok(file) = self.checked_payload(true) else {
                    return;
                };
                if delete_by_handle(&file).is_ok() {
                    drop(file);
                    let _ = delete_by_handle(&self.dir.handle);
                }
                return;
            }
            match self
                .remove_profile_contents()
                .and_then(|_| delete_by_handle(&self.dir.handle))
            {
                Ok(()) => return,
                Err(e) if e.kind() == io::ErrorKind::InvalidData => return,
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
    }
}

/// Waits up to 5 seconds for the WebView2 browser process to exit after the view and context are
/// dropped, then deletes the isolated WebView2 profile temp directory cleanly.
pub fn close_browser(browser_pid: Option<u32>, profile: TempDir) {
    if let Some(pid) = browser_pid.filter(|&p| p != 0) {
        // SAFETY: Synchronizing on the WebView2 browser PID queried before view drop; handle is closed.
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                let _ = WaitForSingleObject(handle, 5000);
                let _ = CloseHandle(handle);
            }
        }
    }
    drop(profile);
}

fn user_temp_root() -> io::Result<PathBuf> {
    // Prefer LocalAppData\Temp via SHGetKnownFolderPath so TEMP overrides cannot redirect staging.
    if let Some(local) = folder(&FOLDERID_LocalAppData) {
        let temp = local.join("Temp");
        if temp.is_dir() || fs::create_dir_all(&temp).is_ok() {
            return Ok(temp);
        }
    }
    Ok(std::env::temp_dir())
}

pub fn local_path(path: &Path) -> bool {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    if components.next() != Some(Component::RootDir)
        || unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } != 3
    {
        return false;
    }
    let mut current = PathBuf::from(format!("{}:\\", letter as char));
    for part in components {
        let Component::Normal(name) = part else {
            return false;
        };
        let text = name.to_string_lossy();
        if text.ends_with(['.', ' '])
            || text.contains(['"', ':', '*', '?', '<', '>', '|'])
            || text.chars().any(char::is_control)
        {
            return false;
        }
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(m) if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0 => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => return false,
        }
    }
    true
}

fn valid_install_dir(folder: &Path) -> bool {
    folder.file_name().is_some()
        && local_path(folder)
        && !folder.is_file()
        && local_path(&folder.join(MAIN_EXE))
}

fn parse_reg_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_end_matches('\0').trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(trimmed)
        .trim();
    if unquoted.is_empty() {
        return None;
    }
    let path = PathBuf::from(unquoted);
    valid_install_dir(&path).then_some(path)
}

fn resolve_install_dir(
    primary: Option<&str>,
    uninstall_loc: Option<&str>,
    local_appdata: Option<PathBuf>,
) -> Option<PathBuf> {
    for candidate in [primary, uninstall_loc].into_iter().flatten() {
        if let Some(dir) = parse_reg_path(candidate) {
            return Some(dir);
        }
    }
    let fallback = local_appdata?.join(PRODUCT_NAME);
    valid_install_dir(&fallback).then_some(fallback)
}

pub fn language(id: u16) -> &'static str {
    match id & 0x3ff {
        0x12 => "ko",
        0x11 => "ja",
        0x04 => "zh",
        _ => "en",
    }
}

pub fn system_language() -> &'static str {
    // SAFETY: GetUserDefaultUILanguage takes no parameters.
    language(unsafe { GetUserDefaultUILanguage() })
}

pub fn system_dark_mode() -> bool {
    read_hkcu_dword(THEME_KEY, "AppsUseLightTheme").is_some_and(|v| v == 0)
}

fn folder(id: &GUID) -> Option<PathBuf> {
    // SAFETY: Copies shell-allocated string before freeing with CoTaskMemFree.
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let path = p.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(p.0.cast()));
        path.filter(|p| p.is_absolute())
    }
}

pub fn install_dir() -> Option<PathBuf> {
    let primary = read_hkcu_string(INSTALL_KEY, None);
    let uninstall = read_hkcu_string(UNINSTALL_KEY, Some("InstallLocation"));
    resolve_install_dir(
        primary.as_deref(),
        uninstall.as_deref(),
        folder(&FOLDERID_LocalAppData),
    )
}

pub fn installed_exe() -> Option<PathBuf> {
    Some(install_dir()?.join(MAIN_EXE))
}

pub fn installed_version() -> Option<String> {
    read_hkcu_string(UNINSTALL_KEY, Some("DisplayVersion"))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

pub fn existing_desktop_shortcut() -> bool {
    let Some(exe) = installed_exe() else {
        return false;
    };
    folder(&FOLDERID_Desktop)
        .is_some_and(|d| owned_shortcut(&d.join(SHORTCUT_FILE), &exe).unwrap_or(false))
}

struct ComGuard(bool);
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: Matches successful CoInitializeEx on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

fn initialize_com() -> io::Result<ComGuard> {
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    // S_OK (0) or S_FALSE (1) requires CoUninitialize; RPC_E_CHANGED_MODE means COM is already active.
    let initialized = hr.0 == 0 || hr.0 == 1;
    if !initialized && hr.0 != -2_147_417_850i32 {
        return Err(io::Error::other(format!("CoInitializeEx failed: {hr:?}")));
    }
    Ok(ComGuard(initialized))
}

fn owned_shortcut(path: &Path, exe: &Path) -> io::Result<bool> {
    let _guard = initialize_com()?;
    let path_w = wide(&path.to_string_lossy());
    let mut target = vec![0u16; 32768];
    unsafe {
        let link: IShellLinkW =
            CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(io::Error::other)?;
        let persist: IPersistFile = link.cast().map_err(io::Error::other)?;
        persist
            .Load(PCWSTR(path_w.as_ptr()), STGM_READ)
            .map_err(io::Error::other)?;
        link.GetPath(&mut target, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
            .map_err(io::Error::other)?;
    }
    let end = target.iter().position(|c| *c == 0).unwrap_or(target.len());
    let target = String::from_utf16_lossy(&target[..end]);
    Ok(target.eq_ignore_ascii_case(&exe.to_string_lossy()))
}

fn sync_shortcut(path: &Path, exe: &Path, enabled: bool) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info) => {
            if !info.is_file()
                || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
                || !owned_shortcut(path, exe).unwrap_or(false)
            {
                return if enabled {
                    Err(io::ErrorKind::AlreadyExists.into())
                } else {
                    Ok(())
                };
            }
            if !enabled {
                return fs::remove_file(path);
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    if enabled {
        create_shortcut(path, exe)
    } else {
        Ok(())
    }
}

fn create_shortcut(link_path: &Path, target_exe: &Path) -> io::Result<()> {
    let _guard = initialize_com()?;
    let target_w = wide(&target_exe.to_string_lossy());
    let workdir_w = wide(
        &target_exe
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_string_lossy(),
    );
    let desc_w = wide(PRODUCT_NAME);
    let link_w = wide(&link_path.to_string_lossy());

    // SAFETY: All UTF-16 buffers outlive the synchronous COM calls.
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| io::Error::other(e.to_string()))?;
        link.SetPath(PCWSTR(target_w.as_ptr()))
            .map_err(|e| io::Error::other(e.to_string()))?;
        link.SetWorkingDirectory(PCWSTR(workdir_w.as_ptr()))
            .map_err(|e| io::Error::other(e.to_string()))?;
        link.SetDescription(PCWSTR(desc_w.as_ptr()))
            .map_err(|e| io::Error::other(e.to_string()))?;
        link.SetIconLocation(PCWSTR(target_w.as_ptr()), 0)
            .map_err(|e| io::Error::other(e.to_string()))?;

        // Set PKEY_AppUserModel_ID so taskbar grouping & toast attribution match Tauri NSIS.
        if let Ok(store) = link.cast::<IPropertyStore>() {
            let key = PROPERTYKEY {
                fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
                pid: 5,
            };
            let mut app_id_w = wide(APP_USER_MODEL_ID);
            let mut variant = ManuallyDrop::new(PROPVARIANT::default());
            let inner = &mut *variant.Anonymous.Anonymous;
            inner.vt = VT_LPWSTR;
            inner.Anonymous.pwszVal = PWSTR(app_id_w.as_mut_ptr());
            let _ = store.SetValue(&key, &*variant);
            let _ = store.Commit();
        }

        let persist: IPersistFile = link.cast().map_err(|e| io::Error::other(e.to_string()))?;
        persist
            .Save(PCWSTR(link_w.as_ptr()), true)
            .map_err(|e| io::Error::other(e.to_string()))?;
    }
    Ok(())
}

pub fn apply_shortcuts(exe: &Path, desktop_shortcut: bool) -> io::Result<()> {
    let start_menu = folder(&FOLDERID_Programs)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Start Menu folder unavailable"))?;
    sync_shortcut(&start_menu.join(SHORTCUT_FILE), exe, true)?;
    match folder(&FOLDERID_Desktop) {
        Some(d) => sync_shortcut(&d.join(SHORTCUT_FILE), exe, desktop_shortcut),
        None if !desktop_shortcut => Ok(()),
        None => Err(io::ErrorKind::NotFound.into()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorkArea {
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    pub dpi_scale: f64,
}

fn work_area_from_hmonitor(hmon: windows::Win32::Graphics::Gdi::HMONITOR) -> Option<WorkArea> {
    if hmon.is_invalid() {
        return None;
    }
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        if !GetMonitorInfoW(hmon, &mut info).as_bool() {
            return None;
        }
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let _ = GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
        let dpi_scale = if dpi_x >= 96 {
            f64::from(dpi_x) / 96.0
        } else {
            1.0
        };
        let r = info.rcWork;
        Some(WorkArea {
            left: r.left,
            top: r.top,
            width: r.left.abs_diff(r.right).max(1),
            height: r.top.abs_diff(r.bottom).max(1),
            dpi_scale,
        })
    }
}

pub fn cursor_monitor() -> Option<WorkArea> {
    unsafe {
        let mut pt = POINT::default();
        GetCursorPos(&mut pt).ok()?;
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        work_area_from_hmonitor(hmon)
    }
}

pub fn window_monitor(hwnd: isize) -> Option<WorkArea> {
    unsafe {
        let hmon = MonitorFromWindow(HWND(hwnd as _), MONITOR_DEFAULTTONEAREST);
        work_area_from_hmonitor(hmon)
    }
}

pub fn style_window(raw: isize, dark: bool) {
    let hwnd = HWND(raw as _);
    let round = DWMWCP_ROUND;
    let dark_val: u32 = u32::from(dark);
    // SAFETY: Synchronous DWM calls against a live HWND owned by the wizard thread.
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&raw const round).cast(),
            size_of_val(&round) as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&raw const dark_val).cast(),
            size_of_val(&dark_val) as u32,
        );
    }
}

fn medium_shell() -> windows::core::Result<bool> {
    unsafe {
        let mut pid = 0;
        let hwnd = GetShellWindow();
        if hwnd.is_invalid() || GetWindowThreadProcessId(hwnd, Some(&mut pid)) == 0 || pid == 0 {
            return Ok(false);
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let mut token = HANDLE::default();
        let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token);
        let _ = CloseHandle(process);
        opened?;
        let mut buf = [0u64; 32];
        let mut len = 0;
        let result = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr().cast()),
            size_of_val(&buf) as u32,
            &mut len,
        );
        let _ = CloseHandle(token);
        result?;
        let label = &*buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>();
        Ok(IsWellKnownSid(label.Label.Sid, WinMediumLabelSid).as_bool())
    }
}

pub fn launch() -> bool {
    let Some(dir) = install_dir() else {
        return false;
    };
    let app = dir.join(MAIN_EXE);
    if !app.is_file() {
        return false;
    }
    match elevated() {
        Ok(false) => return Command::new(app).current_dir(dir).spawn().is_ok(),
        Ok(true) if medium_shell().unwrap_or(false) => {}
        _ => return false,
    }
    let Some(root) = folder(&FOLDERID_Windows) else {
        return false;
    };
    Command::new(root.join("explorer.exe"))
        .current_dir(root)
        .arg(app)
        .spawn()
        .is_ok()
}

pub fn unavailable() {
    let text = match system_language() {
        "ko" => "설치 화면을 열 수 없습니다. WebView2 런타임과 임시 폴더 권한을 확인해 주세요.",
        "ja" => {
            "セットアップを開けません。WebView2 ランタイムと一時フォルダーの権限をご確認ください。"
        }
        "zh" => "无法打开安装窗口。请检查 WebView2 运行时和临时文件夹权限。",
        _ => "Cannot open setup. Check the WebView2 Runtime and temporary folder permissions.",
    };
    unsafe {
        let _ = MessageBoxW(
            None,
            &HSTRING::from(text),
            w!("KiloFit Setup"),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_dir_prefers_the_product_key_then_the_uninstall_entry() {
        let scratch = TempDir::webview().unwrap();
        let current = scratch.path().join("Current");
        let listed = scratch.path().join("Listed");
        let root = scratch.path().to_path_buf();
        let quoted = format!("\"{}\"", listed.display());

        assert_eq!(
            resolve_install_dir(
                Some(&current.to_string_lossy()),
                Some(&quoted),
                Some(root.clone())
            ),
            Some(current)
        );
        // Tauri writes InstallLocation with quotes.
        assert_eq!(
            resolve_install_dir(None, Some(&quoted), Some(root.clone())),
            Some(listed)
        );
        // Fresh installs default to %LOCALAPPDATA%\KiloFit; unsafe paths fall back to it.
        for (primary, uninstall) in [
            (None, None),
            (Some(r"\\evil\share\KiloFit"), Some(r"C:\bad\..\KiloFit")),
        ] {
            assert_eq!(
                resolve_install_dir(primary, uninstall, Some(root.clone())),
                Some(root.join("KiloFit"))
            );
        }
    }

    #[test]
    fn webview_profile_cleanup_and_isolation() {
        let one = TempDir::webview().unwrap();
        let two = TempDir::webview().unwrap();
        let path = one.path().to_owned();
        assert_ne!(path, two.path());
        fs::create_dir(path.join("profile")).unwrap();
        fs::write(path.join("profile").join("data"), b"preview").unwrap();
        close_browser(None, one);
        assert!(!path.exists());
        assert!(two.path().is_dir());
    }

    #[test]
    fn reject_non_local_ancestors() {
        for path in [
            r"relative",
            r"C:temp",
            r"\\remote\temp",
            r"\\?\C:\Temp",
            r"C:\..\Temp",
        ] {
            assert!(PinnedDir::ancestors(Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn staged_payload_stays_locked_and_is_removed_by_identity() {
        let mut dir = TempDir::staging().unwrap();
        let root = dir.path().to_owned();
        let path = dir.payload_path();
        drop(dir.create_payload().unwrap());
        let image = dir.lock_payload().unwrap();
        let launch_guard = dir.lock_payload().unwrap();
        assert!(OpenOptions::new().write(true).open(&path).is_err());
        assert!(fs::remove_file(&path).is_err());
        assert!(fs::rename(&root, root.with_extension("other")).is_err());
        drop((image, launch_guard, dir));
        assert!(!root.exists());
    }

    #[test]
    fn payload_replacement_stops_launch_and_cleanup() {
        for check_launch in [true, false] {
            let mut dir = TempDir::staging().unwrap();
            let root = dir.path().to_owned();
            let original = root.join("original");
            let path = dir.payload_path();
            drop(dir.create_payload().unwrap());
            fs::rename(&path, &original).unwrap();
            fs::write(&path, []).unwrap();
            if check_launch {
                assert_eq!(
                    dir.lock_payload().unwrap_err().kind(),
                    io::ErrorKind::InvalidData
                );
            }
            drop(dir);
            assert!(path.exists() && original.exists());
            fs::remove_file(&path).unwrap();
            fs::remove_file(&original).unwrap();
            fs::remove_dir(&root).unwrap();
        }
    }

    #[test]
    fn language_maps_all_four_locales() {
        for (id, code) in [
            (0x0412, "ko"),
            (0x0409, "en"),
            (0x0411, "ja"),
            (0x0804, "zh"),
            (0x0404, "zh"),
            (0x0407, "en"),
        ] {
            assert_eq!(language(id), code);
        }
    }

    #[test]
    fn create_shortcut_writes_valid_lnk_and_respects_ownership() {
        let dir = TempDir::webview().unwrap();
        let target = std::env::current_exe().unwrap();
        let link = dir.path().join("KiloFitTest.lnk");
        create_shortcut(&link, &target).unwrap();
        assert!(fs::metadata(&link).unwrap().len() > 100);
        let other = dir.path().join("other.exe");
        assert!(owned_shortcut(&link, &target).unwrap());
        assert!(!owned_shortcut(&link, &other).unwrap());
        sync_shortcut(&link, &other, false).unwrap();
        assert_eq!(
            sync_shortcut(&link, &other, true).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert!(owned_shortcut(&link, &target).unwrap());
        sync_shortcut(&link, &target, false).unwrap();
        assert!(!link.exists());
    }
}
