# Tauri and Local Agent RustSec review

The 2026-12-15 UTC review covers the Tauri 2.13.0 lockfile after both Rust targets moved to `serde_json` 1.0.157, the `serde` family 1.0.230 and `pin-project-lite` 0.2.19. The review JSON records the SHA-256 with LF line endings. The all-targets graph check, OSV and both RustSec audits passed on the updated locks. The existing chrono exception expires on 2026-12-31. [Advisory](https://github.com/RustSec/advisory-db/blob/e6a4960f44887d97ef7978baf51dbfcb12c89ef2/crates/chrono/RUSTSEC-2026-0543.md) · [CI checks](https://github.com/Rick-953/RAI/actions/runs/49622854379)

| Advisory | Current evidence | Decision |
| --- | --- | --- |
| RUSTSEC-2024-0370 | `proc-macro-error` is absent from the Tauri lockfile. | Remove the exception. |
| RUSTSEC-2024-0411 through RUSTSEC-2024-0420 | RustSec withdrew all ten GTK 3 binding advisories on 2026-08-14. The lockfile uses GTK bindings at 0.19.0. | Remove the exceptions. |
| RUSTSEC-2024-0429 | RustSec lists glib 0.20.0 as the first fixed version. The lockfile uses 0.22.11. | Remove the exception. |
| RUSTSEC-2026-0543 | `chrono` 0.4.45 is an unmaintained optional `serde_with` dependency with no listed fix. The resolved Tauri build graph excludes it. | Keep this Tauri lockfile exception through 2026-12-31. |
| RUSTSEC-2026-0620 | RustSec lists `curve25519-dalek` 5.1.0 as the first fixed version. Local Agent resolves 5.1.0 via `ed25519-dalek` 3.0.0. | Audit Local Agent with no exceptions. |

The Tauri check uses `cargo tree --locked --manifest-path src-tauri/Cargo.toml --all-features --target all --edges normal,build,dev --prefix none`. CI fails if the output is empty or contains a `chrono v` package. The expiry regression requires the same exception ID in the review, OSV configuration and Cargo audit job, and requires a new review when the lockfile changes.
