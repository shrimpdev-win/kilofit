# KiloFit architecture

This describes version 0.2.0. The app identifier is `win.shrimpdev.kilofit`.

## Overview

| Part | Responsibility |
| --- | --- |
| `src/` (React 19, TypeScript, Vite) | List, selection, presets, comparison, settings and translations |
| `src-tauri/src/inputs.rs` | File and folder scans, duplicate detection, header checks, file identities |
| `src-tauri/src/pipeline.rs` | Decoding, orientation, color, resizing, encoding, target size search, metadata |
| `src-tauri/src/jobs.rs` | Batch plans, worker pool, memory budget, pause, cancel, progress |
| `src-tauri/src/output.rs`, `output/journal.rs` | File names, conflicts, atomic writes, replacement and recovery |
| `src-tauri/src/preview.rs` | Estimates, thumbnails, comparison images |
| `src-tauri/src/storage.rs` | Settings and presets |
| `installer/` | Setup program around the NSIS package |

Image data stays in Rust. The interface receives metadata and progress over Tauri commands and channels, and loads thumbnails and comparison images through the private `imgbatch` protocol. In a browser, `src/lib/mockBackend.ts` replaces the Rust backend, which is how the browser tests run.

## Converting an image

1. The file header is checked before decoding. Animated images are rejected, and files over 96 MiB are not loaded.
2. The EXIF orientation is applied. ICC profiles are converted to sRGB.
3. The image is resized. Large JPEG files are decoded at a reduced scale when the output is much smaller.
4. The result is encoded as JPEG, PNG or WebP, and the selected metadata is written.
5. The size rules are checked on the complete file.

### Target size

KB means 1,000 bytes. For JPEG and WebP the search tries quality 95 and 40 and then bisects between them, with at most seven encodings per resolution. It stops early when a result is within 3% below the limit. If shrinking is allowed, smaller dimensions are tried next. PNG is encoded losslessly and only checked against the limit. A file over the limit is never saved. It is reported as `targetUnmet`.

## Batches and memory

A batch works on a fixed plan of files, rules and destination. The pool uses one thread less than the available cores, between one and eight. Each image reserves its estimated memory first. The shared budget follows the available physical memory and stays between 128 and 480 MiB. A failure inside a codec is caught per image, so the remaining images continue.

Progress is sent at most every 80 ms, and only after the interface has acknowledged the previous update.

## Writing files

Results are written to a temporary file in the destination folder, flushed and then published under their final name. Existing files are not overwritten unless that was chosen. Replacing originals needs a separate confirmation. Pending operations are recorded in `pending_ops.json`. If a replacement was interrupted and its state is unclear, the files are left in place and the job reports `recoveryRequired`.

## Local data

Settings and presets are stored as `settings.json` and `presets.json` in the app data folder of the current user. If a file was written by a newer version, the app opens it read-only. Crash records contain only the time, version, source file name and line.

## Setup program

`npx tauri build` creates the NSIS and MSI packages. `npm run build:setup` embeds the NSIS package in the setup program together with its SHA-256 digest. The setup program verifies the package before running it and refuses to replace a newer version. If WebView2 is not available, it opens the standard NSIS interface.
