# Contributing to `director_console`

Thank you for contributing! This guide covers the local development workflow and engineering standards enforced across the repository.

## Prerequisites

- **Rust 1.89+** with `rustfmt` and `clippy`
- **Node.js 22+** and **pnpm** (version declared in `packageManager` of `package.json`)
- **FFmpeg 5.1+** (`ffmpeg` and `ffprobe` on `PATH`)
- **Chrome / Chromium** and `unzip` (only required for `pnpm run test:e2e`)

## Local Development

```sh
pnpm install --frozen-lockfile
pnpm run build:web
cargo run -- serve --web-dir web
```

Using `--web-dir web` serves static files directly from disk, so frontend edits only require `pnpm run build:web` and a browser refresh without recompiling Rust. Release builds (`cargo build --release` / `cargo install --path .`) embed `web/dist/` directly into the binary via `build.rs`.

## Required Checks

Run the full check suite before opening a PR:

```sh
pnpm run check
```

This verifies:

1. `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets --all-features -- -D warnings`
2. `biome check --error-on-warnings` across `web/`, `tests/`, `scripts/`, and `commitlint.config.mjs`
3. `tsc -p web/tsconfig.json --noEmit` (`strict`, `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`)
4. `node scripts/check-ssot.mjs` (manifest name/version, MCP config, Skill, and `CHANGELOG.md` parity)
5. `cargo test --workspace --locked` and `git diff --exit-code -- web/generated` (`ts-rs` bindings stay in sync)
6. `pnpm run build:web`

For browser & MCP end-to-end verification:

```sh
pnpm run test:e2e
```

## Engineering Conventions

- **Requirements traceability**: When adding or changing user-facing behavior, update `REQUIREMENTS.md` alongside the implementation and acceptance tests.
- **Model SSOT (`ts-rs`)**: Rust structs in `src/project.rs` and `src/library.rs` generate `web/generated/*.ts` during `cargo test`. Never hand-edit `web/generated/*.ts`; commit regenerated bindings together with Rust model changes.
- **Version SSOT**: `Cargo.toml` (`[package].version`) is the canonical version. Keep `package.json`, `plugin.json`, `.claude-plugin/plugin.json`, and `CHANGELOG.md` in sync—`pnpm run check:version` enforces this automatically.
- **Commit messages**: Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `ci:`, `chore:`). Local `.husky/commit-msg` and CI validate commit headers automatically.
- **Zero-warning policy**: Do not add blanket lint suppressions (`#![allow(...)]` or global rule disables); fix root causes or document any rare targeted exception.
