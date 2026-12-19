use crate::platform::{self, TempDir};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    io::{self, Write},
    process::Command,
};

include!(concat!(env!("OUT_DIR"), "/payload.rs"));

static PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.bin"));

pub const CANCELLED: i32 = 1223;
pub const INSTALL_BUSY: i32 = 1618;
pub const DOWNGRADE_BLOCKED: i32 = 1638;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
    Missing,
    InvalidArgs,
    Extract,
    Integrity,
    Newer,
    Conflict,
    Install,
    Options,
    Launch,
    Busy,
}

impl Failure {
    pub fn code(self) -> i32 {
        match self {
            Self::Missing => 2,
            Self::InvalidArgs => 87,
            Self::Extract => 110,
            Self::Integrity => 23,
            Self::Newer => DOWNGRADE_BLOCKED,
            Self::Conflict => 32,
            Self::Install => 1603,
            Self::Options => 1603,
            Self::Launch => 193,
            Self::Busy => 1618,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Verify,
    Install,
    Options,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Options {
    pub desktop_shortcut: bool,
    /// Start KiloFit from the finished screen; the page shows it and can still be closed.
    pub auto_launch: bool,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct InstallState {
    pub nsis_done: bool,
    pub options_done: bool,
    pub upgraded: bool,
    pub options: Options,
}

impl InstallState {
    pub fn new(options: Options, upgraded: bool) -> Self {
        Self {
            nsis_done: false,
            options_done: false,
            upgraded,
            options,
        }
    }

    pub fn failure(&self) -> Failure {
        if self.nsis_done {
            Failure::Options
        } else {
            Failure::Install
        }
    }

    pub fn run(&mut self, progress: impl Fn(Stage)) -> Result<i32, Failure> {
        self.execute(
            || {
                progress(Stage::Verify);
                let (mut dir, image) = stage_and_verify()?;
                progress(Stage::Install);
                let mut command = Command::new(dir.payload_path());
                command.current_dir(dir.path()).args(["/S", "/NS"]);
                if platform::installed_version().is_some() {
                    command.arg("/UPDATE");
                }
                let launch_guard = dir.lock_payload().map_err(|_| Failure::Integrity)?;
                let mut child = command.spawn().map_err(|_| Failure::Install)?;
                drop(launch_guard);
                let status = child.wait().map_err(|_| Failure::Install)?;
                drop(image);
                drop(dir);
                Ok(status.code().unwrap_or(1603))
            },
            |opts| {
                progress(Stage::Options);
                apply_options(opts)
            },
        )
    }

    fn execute(
        &mut self,
        nsis: impl FnOnce() -> Result<i32, Failure>,
        options: impl FnOnce(Options) -> Result<(), Failure>,
    ) -> Result<i32, Failure> {
        if !self.nsis_done {
            let code = nsis()?;
            if code == CANCELLED {
                return Ok(CANCELLED);
            }
            if code == DOWNGRADE_BLOCKED {
                return Err(Failure::Newer);
            }
            if code == INSTALL_BUSY {
                return Err(Failure::Busy);
            }
            if code == 2 || code == 32 {
                return Err(Failure::Conflict);
            }
            if code != 0 {
                return Err(Failure::Install);
            }
            self.nsis_done = true;
        }
        options(self.options)?;
        self.options_done = true;
        Ok(0)
    }
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
struct HeadlessArgs {
    no_shortcuts: bool,
    update_mode: bool,
    relaunch: bool,
    desktop_shortcut: Option<bool>,
}

impl HeadlessArgs {
    fn parse(args: &[OsString]) -> Result<Self, Failure> {
        let mut parsed = Self::default();
        for arg in args {
            match arg.to_str() {
                Some("/NS") if !parsed.no_shortcuts => parsed.no_shortcuts = true,
                Some("/UPDATE") if !parsed.update_mode => parsed.update_mode = true,
                Some("/R") if !parsed.relaunch => parsed.relaunch = true,
                Some("/KILOFIT_DESKTOP=1") if parsed.desktop_shortcut.is_none() => {
                    parsed.desktop_shortcut = Some(true)
                }
                Some("/KILOFIT_DESKTOP=0") if parsed.desktop_shortcut.is_none() => {
                    parsed.desktop_shortcut = Some(false)
                }
                _ => return Err(Failure::InvalidArgs),
            }
        }
        if parsed.no_shortcuts && parsed.desktop_shortcut.is_some() {
            return Err(Failure::InvalidArgs);
        }
        Ok(parsed)
    }
}

pub fn newer_installed(installed: Option<&str>, candidate: &str) -> bool {
    fn components(s: &str) -> Option<[u32; 4]> {
        let mut parts = [0; 4];
        let core = s
            .trim()
            .trim_start_matches(['v', 'V'])
            .split(['-', '+'])
            .next()?;
        if core.is_empty() {
            return None;
        }
        for (i, num) in core.split('.').enumerate() {
            *parts.get_mut(i)? = num.parse().ok()?;
        }
        Some(parts)
    }
    matches!(
        (installed.and_then(components), components(candidate)),
        (Some(old), Some(new)) if old > new
    )
}

pub fn headless(args: &[OsString]) -> Option<Result<i32, Failure>> {
    let is_silent = |a: &OsString| a.eq_ignore_ascii_case("/S") || a == "--silent";
    if !args.iter().any(is_silent) {
        return None;
    }
    let rest: Vec<_> = args.iter().filter(|a| !is_silent(a)).cloned().collect();
    Some(HeadlessArgs::parse(&rest).and_then(run_silent))
}

fn verify(mut input: impl io::Read, expected_hash: &str) -> Result<(), Failure> {
    if expected_hash.is_empty() {
        return Err(Failure::Integrity);
    }
    let mut sha = Sha256::new();
    io::copy(&mut input, &mut sha).map_err(|_| Failure::Extract)?;
    if format!("{:x}", sha.finalize()) != expected_hash {
        return Err(Failure::Integrity);
    }
    Ok(())
}

fn stage_and_verify() -> Result<(TempDir, std::fs::File), Failure> {
    if newer_installed(
        platform::installed_version().as_deref(),
        env!("CARGO_PKG_VERSION"),
    ) {
        return Err(Failure::Newer);
    }
    if !HAS_PAYLOAD {
        return Err(Failure::Missing);
    }
    if PAYLOAD.len() as u64 != PAYLOAD_BYTES || PAYLOAD.is_empty() {
        return Err(Failure::Integrity);
    }
    let mut dir = TempDir::staging().map_err(|_| Failure::Extract)?;
    {
        let mut file = dir.create_payload().map_err(|_| Failure::Extract)?;
        file.write_all(PAYLOAD)
            .and_then(|_| file.sync_all())
            .map_err(|_| Failure::Extract)?;
    }
    let mut image = dir.lock_payload().map_err(|_| Failure::Integrity)?;
    verify(&mut image, KILOFIT_NSIS_SHA256)?;
    Ok((dir, image))
}

fn spawn_nsis(nsis_args: &[&str]) -> Result<i32, Failure> {
    let (mut dir, image) = stage_and_verify()?;
    let mut command = Command::new(dir.payload_path());
    command.current_dir(dir.path()).args(nsis_args);
    let launch_guard = dir.lock_payload().map_err(|_| Failure::Integrity)?;
    let mut child = command.spawn().map_err(|_| Failure::Install)?;
    drop(launch_guard);
    let status = child.wait().map_err(|_| Failure::Install)?;
    drop(image);
    drop(dir);
    Ok(status.code().unwrap_or(1603))
}

fn run_silent(args: HeadlessArgs) -> Result<i32, Failure> {
    let mut nsis_args = vec!["/S"];
    if args.no_shortcuts || args.desktop_shortcut.is_some() {
        nsis_args.push("/NS");
    }
    if args.update_mode || platform::installed_version().is_some() {
        nsis_args.push("/UPDATE");
    }
    if args.relaunch {
        nsis_args.push("/R");
    }
    let code = spawn_nsis(&nsis_args)?;
    if code != 0 {
        return Ok(code);
    }
    if let Some(desktop) = args.desktop_shortcut {
        let exe = platform::installed_exe().ok_or(Failure::Options)?;
        platform::apply_shortcuts(&exe, desktop).map_err(|_| Failure::Options)?;
    }
    Ok(0)
}

pub fn apply_options(options: Options) -> Result<(), Failure> {
    let exe = platform::installed_exe().ok_or(Failure::Options)?;
    if !exe.is_file() {
        return Err(Failure::Options);
    }
    platform::apply_shortcuts(&exe, options.desktop_shortcut).map_err(|_| Failure::Options)
}

pub fn run_fallback_nsis() -> Result<i32, Failure> {
    spawn_nsis(&[])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_downgrade_a_newer_installation() {
        assert!(newer_installed(Some("0.10.0"), "0.2.0"));
        assert!(newer_installed(Some("0.2.1"), "0.2.0"));
        assert!(newer_installed(Some("v0.2.0.1"), "0.2.0"));
        assert!(!newer_installed(Some("0.2.0"), "0.2.0"));
        assert!(!newer_installed(Some("0.2.0.0"), "0.2.0"));
        assert!(!newer_installed(Some("0.1.0"), "0.2.0"));
        assert!(!newer_installed(None, "0.2.0"));
        assert_eq!(Failure::Newer.code(), 1638);
    }

    #[test]
    fn exact_bytes_and_embedded_digest() {
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        verify(&b"abc"[..], expected).unwrap();
        assert_eq!(verify(&b"abd"[..], expected), Err(Failure::Integrity));
        assert_eq!(verify(&b"abc"[..], ""), Err(Failure::Integrity));
        assert_eq!(HAS_PAYLOAD, !PAYLOAD.is_empty());
        if HAS_PAYLOAD {
            verify(PAYLOAD, KILOFIT_NSIS_SHA256).unwrap();
        } else {
            let mut state = InstallState::new(Options::default(), false);
            assert_eq!(state.run(|_| {}), Err(Failure::Missing));
        }
    }

    #[test]
    fn retry_options_keeps_choices_and_never_reruns_nsis() {
        let opts = Options {
            desktop_shortcut: false,
            auto_launch: true,
        };
        let mut state = InstallState::new(opts, true);
        let mut nsis_runs = 0;
        let mut opt_runs = 0;
        for outcome in [Err(Failure::Options), Err(Failure::Options), Ok(())] {
            let res = state.execute(
                || {
                    nsis_runs += 1;
                    Ok(0)
                },
                |passed| {
                    assert_eq!(passed, opts);
                    opt_runs += 1;
                    outcome
                },
            );
            assert_eq!(res, outcome.map(|()| 0));
            assert!(state.nsis_done);
            assert_eq!(state.options_done, outcome.is_ok());
        }
        assert_eq!((nsis_runs, opt_runs), (1, 3));
    }

    #[test]
    fn failed_or_downgraded_nsis_never_runs_options() {
        let mut state = InstallState::default();
        assert_eq!(
            state.execute(|| Ok(DOWNGRADE_BLOCKED), |_| panic!()),
            Err(Failure::Newer)
        );
        assert_eq!(
            state.execute(|| Ok(INSTALL_BUSY), |_| panic!()),
            Err(Failure::Busy)
        );
        assert_eq!(
            state.execute(|| Ok(32), |_| panic!()),
            Err(Failure::Conflict)
        );
        assert_eq!(state.execute(|| Ok(CANCELLED), |_| panic!()), Ok(CANCELLED));
        assert!(!state.nsis_done && !state.options_done);
    }

    #[test]
    fn headless_flags_are_strictly_allowlisted() {
        assert_eq!(headless(&[]), None);
        assert_eq!(headless(&["/NS".into()]), None);
        assert_eq!(
            headless(&["/S".into(), "/NS".into(), "/KILOFIT_DESKTOP=1".into()]),
            Some(Err(Failure::InvalidArgs))
        );
        for bad in [
            "/D=C:\\other",
            "--evil",
            "/KILOFIT_DESKTOP=2",
            "/KILOFIT_AUTOSTART=1",
            "",
        ] {
            assert_eq!(
                headless(&["/S".into(), bad.into()]),
                Some(Err(Failure::InvalidArgs))
            );
        }
        assert_eq!(
            headless(&["/S".into(), "/NS".into(), "/NS".into()]),
            Some(Err(Failure::InvalidArgs))
        );
        if !HAS_PAYLOAD {
            for silent in ["/S", "/s", "--silent"] {
                assert_eq!(
                    headless(&[silent.into(), "/KILOFIT_DESKTOP=0".into()]),
                    Some(Err(Failure::Missing))
                );
            }
        }
    }
}
