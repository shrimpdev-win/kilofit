#![windows_subsystem = "windows"]

mod payload;
mod platform;
mod wizard;

fn main() {
    // Strip all WEBVIEW2_* env vars and lock down Win32 DLL search order before any threads start.
    platform::clear_webview_environment();
    if platform::harden_dll_search().is_err() {
        std::process::exit(1);
    }

    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let Some(result) = payload::headless(&args) {
        let code = match result {
            Ok(code) => code,
            Err(err) => err.code(),
        };
        std::process::exit(code);
    }

    let code = match wizard::show() {
        Ok(code) => code,
        Err(_) if payload::HAS_PAYLOAD => match payload::run_fallback_nsis() {
            Ok(code) => code,
            Err(_) => {
                platform::unavailable();
                1
            }
        },
        Err(_) => {
            platform::unavailable();
            1
        }
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    #[test]
    fn tauri_identity_constants_match_manifest() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../../src-tauri/tauri.conf.json")).unwrap();
        assert_eq!(conf["productName"], crate::platform::PRODUCT_NAME);
        assert_eq!(conf["identifier"], crate::platform::APP_USER_MODEL_ID);
        assert_eq!(conf["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(conf["bundle"]["publisher"], "shrimpdev");
        assert_eq!(conf["bundle"]["license"], env!("CARGO_PKG_LICENSE"));
        // No `mainBinaryName`: Tauri installs the Cargo package name as the executable.
        assert!(conf.get("mainBinaryName").is_none());
        let package = include_str!("../../src-tauri/Cargo.toml")
            .lines()
            .find_map(|line| line.strip_prefix("name = "))
            .unwrap()
            .trim_matches('"');
        assert_eq!(format!("{package}.exe"), crate::platform::MAIN_EXE);
        assert_eq!(
            format!("{}.lnk", crate::platform::PRODUCT_NAME),
            crate::platform::SHORTCUT_FILE
        );
    }
}
