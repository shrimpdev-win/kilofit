use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

fn is_valid_nsis_pe(bytes: &[u8]) -> bool {
    bytes.starts_with(b"MZ")
        && bytes
            .chunks(512)
            .skip(1)
            .any(|block| block.get(4..20) == Some(b"\xef\xbe\xad\xdeNullsoftInst"))
}

fn main() {
    const ICON: &str = "../src-tauri/icons/icon.ico";
    const APP_MARK: &str = "../src-tauri/icons/128x128@2x.png";

    println!("cargo:rerun-if-env-changed=KILOFIT_NSIS_PAYLOAD");
    for path in [
        ICON,
        APP_MARK,
        "setup.manifest",
        "src/wizard.html",
        "src/wizard.css",
        "src/wizard.js",
        "src/translations.json",
        "src/notices.txt",
        "../src-tauri/tauri.conf.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }

    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let dest = out.join("payload.bin");
    let version = env::var("CARGO_PKG_VERSION").expect("CARGO_PKG_VERSION");

    let (hash, len) = match env::var_os("KILOFIT_NSIS_PAYLOAD") {
        Some(path) if !path.is_empty() => {
            let source = PathBuf::from(path)
                .canonicalize()
                .expect("missing KILOFIT_NSIS_PAYLOAD");
            println!("cargo:rerun-if-changed={}", source.display());
            let bytes = fs::read(&source).expect("read NSIS payload");
            assert!(
                is_valid_nsis_pe(&bytes),
                "KILOFIT_NSIS_PAYLOAD must be a raw NSIS executable (MZ + 512-byte-aligned NullsoftInst signature), refusing double-wrap: {}",
                source.display()
            );
            let digest = format!("{:x}", Sha256::digest(&bytes));
            fs::write(&dest, &bytes).expect("embed NSIS payload");
            (digest, bytes.len() as u64)
        }
        _ => {
            assert_ne!(
                env::var("PROFILE").as_deref(),
                Ok("release"),
                "release builds require KILOFIT_NSIS_PAYLOAD"
            );
            fs::write(&dest, []).expect("write empty debug payload");
            (String::new(), 0u64)
        }
    };

    fs::write(
        out.join("payload.rs"),
        format!(
            "pub const HAS_PAYLOAD: bool = {};\npub const KILOFIT_NSIS_SHA256: &str = {hash:?};\npub const PAYLOAD_BYTES: u64 = {len};\n",
            !hash.is_empty()
        ),
    )
    .expect("write payload metadata");

    tauri_winres::WindowsResource::new()
        .set_icon(ICON)
        .set_manifest_file("setup.manifest")
        .set("ProductName", "KiloFit")
        .set("FileDescription", "KiloFit Setup")
        .set("CompanyName", "shrimpdev")
        .set("LegalCopyright", "Copyright (c) 2026 shrimpdev")
        .set("OriginalFilename", "kilofit-setup.exe")
        .set("ProductVersion", &version)
        .set("FileVersion", &version)
        .compile()
        .expect("embed KiloFit Setup Win32 resources");
}
