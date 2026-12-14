# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-14

### Added

- Local storyboard v2 data model with batches, unified timeline tracks, atomic revisioned changes, whole-document validation, and automatic v1-to-v2 SQLite migration.
- Native `stdio` MCP server (`director_console mcp`) exposing 19 schema-generated tools for projects, drafts, atomic edits, media imports, frame-chain handoffs, edit-package ZIP exports, and a shared character card library.
- Embedded zero-bundler ES2022 TypeScript web console (`director_console serve`) with overview timeline, multi-lane batch review sidebar, frame-exact stepping, draggable shot-trim pushpins, frame-region comments, batch toggling, reference/take cleanup, and draft-safe live refresh.
- Self-contained single-binary packaging via `build.rs` web asset embedding (with `--web-dir` dev override), runtime `--data-dir` resolution, and bundled SQLite (`rusqlite/bundled`).
- Engineering guardrails: MIT `LICENSE`, bilingual `README.md` / `README.en.md`, `CONTRIBUTING.md`, `AGENTS.md`, `pnpm` + Biome + strict TypeScript checks, `scripts/check-ssot.mjs` parity verification, resilient `.husky` hooks, and split GitHub Actions CI & Release workflows.
- Automated Rust unit tests (`project`, `mcp`, `media`, `library`, `server`, `main`) and isolated headless Chrome + MCP end-to-end tests (`tests/e2e.mjs`).
