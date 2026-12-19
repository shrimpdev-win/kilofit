<p align="center"><img src="src-tauri/icons/app-icon.svg" width="88" alt="KiloFit"></p>
<h1 align="center">KiloFit</h1>
<p align="center">Batch-resize and compress photos to exact dimensions and a target file size, entirely on your Windows PC.</p>

<p align="center">
  <a href="https://shrimpdev.win/en/programs/kilofit/"><img alt="Download on shrimpdev.win" src="https://img.shields.io/badge/Download-shrimpdev.win-e5484d?style=flat"></a>
  <a href="https://github.com/shrimpdev-win/kilofit/actions/workflows/check.yml"><img alt="Checks" src="https://github.com/shrimpdev-win/kilofit/actions/workflows/check.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/License-GPL--3.0--only-1f6feb"></a>
  <a href="https://shrimpdev.win/en/programs/kilofit/"><img alt="Version v0.2.0" src="https://img.shields.io/badge/Version-v0.2.0-15803d"></a>
  <img alt="Rust · Tauri 2 · React 19" src="https://img.shields.io/badge/Stack-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20React%2019-43556c">
  <img alt="Windows 10 / 11 x64" src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078d4">
  <img alt="EN · KO · JA · ZH" src="https://img.shields.io/badge/Languages-EN%20%C2%B7%20KO%20%C2%B7%20JA%20%C2%B7%20ZH-654e88">
</p>

<p align="center">
  <strong><a href="https://shrimpdev.win/en/programs/kilofit/">Official Website &amp; Windows Download (shrimpdev.win)</a></strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.ko.md">한국어</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hero-light.png">
  <img src="docs/screenshots/hero-light.png" alt="KiloFit main window: a list of sample photos with resolution, estimated size and savings, next to the conversion settings" width="100%">
</picture>

*Screenshots show the Korean interface with generated sample pictures. The app is also available in English, Japanese and Simplified Chinese.*

---

## Why KiloFit?

Shops, blogs and application forms often ask for photos of a certain size "under 500 KB". KiloFit applies both limits to a whole folder at once and shows the expected result before you start.

- **Local only.** Photos are converted on your PC and are never uploaded. There is no account.
- **A target size that is kept.** Set a limit in KB and KiloFit searches for the highest quality that fits. A photo that cannot fit is reported, not saved over the limit.
- **Originals stay safe.** Results go to an `output` folder by default, and name conflicts get a number. Replacing originals is a separate option with its own confirmation.

## Key Features

| Feature | What it does |
| --- | --- |
| **Resize** | Long edge, width, height, fit, percentage, center crop or padding, with optional protection against enlarging |
| **Formats** | Reads and writes JPEG, PNG and WebP. Animated images are skipped |
| **Compression** | Quality, target size (KB) or lossless, depending on the format |
| **Estimates** | Expected dimensions, size and savings for every checked photo before conversion |
| **Large comparison** | Original and result side by side at fit, 100% or 200%, with format and quality controls |
| **Growth guard** | Skips a photo when the result would not be smaller, or copies the original when it already meets every rule |
| **Metadata** | Removes GPS, EXIF and other metadata by default. You can keep only the copyright fields, or keep everything |
| **Presets** | Six editable built-in presets, plus your own with `Alt+1` to `Alt+9` shortcuts |
| **Batch control** | Pause, resume, cancel, and retry only the failed photos |
| **Output rules** | File name patterns such as `{name}`, `{width}`, `{height}` and `{index}`, and optional subfolder structure |
| **Appearance** | Five color palettes, light, dark and system themes |

<p align="center">
  <img src="docs/screenshots/compare-light.png" alt="Large comparison window with a divider between the original and the estimated result" width="100%">
</p>

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+O` / `Ctrl+Shift+O` | Add files / add a folder |
| `Ctrl+F` | Search the list |
| `Ctrl+Enter` | Start the conversion |
| `Alt+1` to `Alt+9` | Apply a preset |
| `Space` / `Delete` | Check or uncheck the selected photo / remove checked photos from the list |
| `Enter` | Open the large comparison |
| `←` / `→`, `0` / `1` / `2` | In the comparison: previous / next photo, fit / 100% / 200% |
| `Esc` | Close the open layer, or ask to cancel a running conversion |

## Download and Install

Get the Windows x64 installer from the official **shrimpdev.win** page. It installs for the current user and does not need administrator rights.

- **English**: [**Download KiloFit on shrimpdev.win**](https://shrimpdev.win/en/programs/kilofit/)
- **한국어**: [**shrimpdev.win에서 KiloFit 내려받기**](https://shrimpdev.win/ko/programs/kilofit/)
- **日本語**: [**shrimpdev.win で KiloFit をダウンロード**](https://shrimpdev.win/ja/programs/kilofit/)
- **简体中文**: [**在 shrimpdev.win 下载 KiloFit**](https://shrimpdev.win/zh/programs/kilofit/)

Official installers are distributed only through shrimpdev.win. The installer is not code-signed yet, so Windows SmartScreen may show a warning.

## Build from Source

### Prerequisites (Windows 10/11 x64)

- [Rust](https://www.rust-lang.org/) stable with the MSVC toolchain, and Visual Studio Build Tools with **Desktop development with C++**
- [Node.js](https://nodejs.org/) 24.15 or newer in the 24 LTS line
- Microsoft Edge WebView2 Runtime (included in Windows 11 and current Windows 10)

### Develop and check

```powershell
npm ci
npm run tauri dev          # run the app
npm run typecheck
npm test                   # frontend unit tests
npm run test:rust          # backend tests
npm run test:installer     # setup program tests
```

The browser tests need Chromium once: run `npx playwright install chromium`, then `npm run test:e2e`.

### Package the installers

```powershell
npx tauri build            # NSIS and MSI packages
npm run build:setup        # wrap the NSIS package in the KiloFit setup program
```

The files are written to `src-tauri/target/release/bundle/`.

## Project Structure

| Path | Contents |
| --- | --- |
| `src/` | React and TypeScript interface, translations, and a mock backend for browser tests |
| `src-tauri/` | Rust backend: image pipeline, batch jobs, safe output and storage |
| `installer/` | Setup program (Rust, `tao`, `wry`) that verifies and runs the embedded NSIS package |
| `e2e/` | Playwright browser and accessibility tests |
| `scripts/` | Icon generation and setup packaging |
| `docs/` | [Architecture](docs/ARCHITECTURE.md) and screenshots |

See also [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

Copyright © 2026 shrimpdev. KiloFit is free software under the **GNU General Public License v3.0 only** (`GPL-3.0-only`). See [LICENSE](LICENSE). Notices for bundled open-source software are in [installer/src/notices.txt](installer/src/notices.txt).
