# Contributing to KiloFit

Thank you for helping to improve KiloFit.

## Principles

- **Local only.** No uploads, telemetry or accounts.
- **Originals are safe.** Every change to file output needs a test for conflicts, cancellation and failure.
- **Four languages.** Every visible text needs English, Korean, Japanese and Simplified Chinese.
- **Accessible.** New controls work with the keyboard and pass the axe checks.

## Setup

Install the prerequisites listed in [README.md](README.md#build-from-source), then run:

```powershell
npm ci
npm run tauri dev
```

## Checks before a pull request

```powershell
npm run typecheck
npm test
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo fmt --manifest-path installer/Cargo.toml -- --check
cargo clippy --locked --manifest-path installer/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path installer/Cargo.toml
node installer/tests/wizard.cjs
```

For interface changes, also run `npm run test:e2e`. The setup tests need Microsoft Edge or Google Chrome.

Please do not commit installers, archives or other build output.

## License

Contributions are licensed under `GPL-3.0-only`. See [LICENSE](LICENSE).
