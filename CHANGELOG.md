# Changelog

Official Windows downloads: [shrimpdev.win](https://shrimpdev.win/en/programs/kilofit/) ([한국어](https://shrimpdev.win/ko/programs/kilofit/)).

## [0.2.0] - 2026-12-19

First public source release, licensed under `GPL-3.0-only`.

### Added

- Setup program with an animated interface in four languages. It verifies the embedded package before running it.
- A journal of pending file replacements, so an interrupted replacement can be checked and recovered.
- Custom selection lists with full keyboard support that follow the palette and theme.

### Changed

- New app icon and a refreshed interface.
- Faster handling of large lists, previews and cancellation.
- Notices close by themselves, 3 seconds for information and 4.5 seconds for errors, and scan results are summarized in one or two lines.
- The app identifier is now `win.shrimpdev.kilofit` and the publisher is `shrimpdev`. Settings and custom presets saved by earlier builds are stored under the previous identifier and are not carried over.

### Fixed

- The app no longer returns to a loading message after a failed list request.

## [0.1.0] - 2026-12-04

### Added

- Batch resizing and conversion between JPEG, PNG and WebP, with quality, lossless and target size (KB) modes.
- Six built-in presets and custom presets.
- Large comparison at fit, 100% and 200%.
- Metadata removal, growth guard and protected output rules.
- Five color palettes, light and dark themes, and English, Korean, Japanese and Simplified Chinese.
