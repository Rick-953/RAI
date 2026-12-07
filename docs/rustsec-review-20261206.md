# Tauri and Local Agent RustSec review

The review on 2026-12-06 UTC used the RustSec advisory database at `7720381ba9643c278c87f0a39c94c5e129d1522d` and the Tauri 2.13.0 lockfile. The review JSON records the SHA-256 of that lockfile with LF line endings. [RustSec database snapshot](https://github.com/RustSec/advisory-db/tree/7720381ba9643c278c87f0a39c94c5e129d1522d)

| Advisory | Current evidence | Decision |
| --- | --- | --- |
| RUSTSEC-2024-0370 | `proc-macro-error` is absent from the Tauri lockfile. | Remove the exception. |
| RUSTSEC-2024-0411 through RUSTSEC-2024-0420 | RustSec withdrew all ten GTK 3 binding advisories on 2026-08-14. The lockfile uses GTK bindings at 0.19.0. | Remove the exceptions. |
| RUSTSEC-2024-0429 | RustSec lists glib 0.20.0 as the first fixed version. The lockfile uses 0.22.11. | Remove the exception. |
| RUSTSEC-2026-0543 | `chrono` 0.4.45 is an unmaintained optional `serde_with` dependency with no listed fix. The resolved Tauri build graph excludes it. | Keep this Tauri lockfile exception through 2026-12-31. |
| RUSTSEC-2026-0620 | RustSec lists `curve25519-dalek` 5.1.0 as the first fixed version. Local Agent resolves 5.1.0 via `ed25519-dalek` 3.0.0. | Audit Local Agent with no exceptions. |

The Tauri check uses `cargo tree --locked --manifest-path src-tauri/Cargo.toml --all-features --target all --edges normal,build,dev --prefix none`. CI fails if the output is empty or contains a `chrono v` package. The expiry regression requires the same exception ID in the review, OSV configuration and Cargo audit job, and requires a new review when the lockfile changes.
