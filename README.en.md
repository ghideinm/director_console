# Director Console (`director_console`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.89%2B-orange.svg)](#installation--quick-start)
[![Platform](https://img.shields.io/badge/Platform-Linux_%7C_macOS_%7C_Windows-informational.svg)](#installation--quick-start)

[简体中文](README.md) | **English**

A local workbench for AI short-film storyboards, characters, scenes, timeline tracks, generation batches, and frame-accurate video review. Agents perform atomic writes over `stdio` MCP while an embedded web console renders the full timeline, batch reviews, and live updates.

---

## Core Features

- **Batches as the generation & review unit**: Group multi-shot generations into one batch (shots do not have to be contiguous in the final edit). Video takes, region comments, approvals, and selections live on the batch, while each shot slices its `[from_frame, to_frame)` source window—adjustable via draggable trim pushpins.
- **Frame-chain handoffs**: Link downstream batches with `after`; once an upstream batch has an approved take, `extract_batch_head` extracts its exact final frame as the downstream head image.
- **Unified timeline tracks**: Story beats, scenes, cast assignments, reference images, audio cues, and custom notes all live as track entries (`story`, `scenes`, `cast`, `reference`, or `free`).
- **Atomic revisions & optimistic locking**: Every write applies a batch of changes, normalizes and validates all references, and bumps `revision` inside one SQLite transaction. Legacy v1 documents auto-upgrade to v2 on read.
- **Single self-contained binary**: Bundles SQLite (`rusqlite/bundled`) and embeds the compiled frontend at build time—no runtime dependency on the source checkout.

---

## Installation & Quick Start

### Prerequisites

- **Rust 1.89+** (building from source)
- **Node.js 22+** and **pnpm** (building the embedded TypeScript web UI)
- **FFmpeg 5.1+** (`ffmpeg` and `ffprobe` on `PATH`)

### Build & Run

```sh
pnpm install --frozen-lockfile
pnpm run build:web
cargo install --path .          # installs standalone `director_console` into ~/.cargo/bin
director_console serve          # opens http://127.0.0.1:7356
```

For MCP client setup (Antigravity, Claude Code, Codex CLI, Claude Desktop), see [docs/agent-integration.md](docs/agent-integration.md) and the bundled skill at [skills/director_console/SKILL.md](skills/director_console/SKILL.md).

---

## Daily Usage & Configuration

### Web Console Views

- **Overview**: Interactive timeline with time ruler, story & scene bands, shots (batch badges & transitions), and custom tracks. Supports zoom, ruler scrubbing, `Shift+Click` batch toggling, side inspector panels, and full-size image preview.
- **Review**: Chronological multi-lane batch rail sidebar, full-clip playback, segment jumps, frame stepping (`←`/`→`, or `Shift+←`/`→` for ±24 frames), draggable IN/OUT cut-point pushpins, frame-region comments, take approval/selection, and take cleanup.
- **Draft-safe live refresh**: While typing a review note, agent updates prompt to reload instead of discarding unsaved text.

### Data Directory Resolution

Default `--data-dir` precedence:

1. Explicit `--data-dir <PATH>` CLI flag
2. `DIRECTOR_DATA_DIR` environment variable
3. Existing `./projects` directory in the current working directory
4. Platform user data directory (Linux `~/.local/share/director_console/projects`, macOS `~/Library/Application Support/director_console/projects`, Windows `%LOCALAPPDATA%\director_console\projects`)

<details>
<summary>Advanced flags, uninstall & troubleshooting</summary>

- **Frontend live iteration**: Run `director_console serve --web-dir web` to serve static assets from disk—run `pnpm run build:web` and refresh the browser without recompiling Rust.
- **Custom port**: `director_console serve --port 8080` (always binds `127.0.0.1` only and enforces loopback `Host`, `Origin`, and `Sec-Fetch-Site` checks).
- **Uninstall**: Run `cargo uninstall director_console` and remove your data directory if no longer needed.
- **FFmpeg error on `-fps_mode`**: Upgrade to FFmpeg 5.1 or newer (Ubuntu 24.04 ships 6.1).

</details>

---

## Project Layout

```text
director_console/
├── build.rs                      # Zero-dep build script embedding web/ assets into the binary
├── Cargo.toml                    # Rust manifest and canonical version SSOT
├── src/
│   ├── main.rs                   # CLI entry point (serve / mcp) & runtime data-dir resolution
│   ├── server.rs                 # Local HTTP server, loopback security guard & review API
│   ├── mcp.rs                    # stdio JSON-RPC MCP server (19 tools + JSON schemas)
│   ├── media.rs                  # FFmpeg/FFprobe probing, frame index, thumbnails, handoffs & ZIP export
│   ├── library.rs                # Cross-project shared character card library
│   └── project/                  # v2 document model, atomic changes, validation, v1->v2 migration & tests
├── web/                          # Zero-bundler ES2022 TypeScript UI + ts-rs generated bindings
├── tests/                        # Self-contained headless Chrome + MCP end-to-end suite
├── scripts/check-ssot.mjs        # Manifest name/version, MCP config & CHANGELOG parity checker
├── skills/director_console/      # Cross-client Agent Skill
└── docs/agent-integration.md     # MCP / plugin integration guide
```

---

## Developer Commands

```sh
pnpm run check       # rustfmt, Clippy (-D warnings), Biome, tsc, SSOT check, Rust tests, ts-rs drift check & web build
pnpm run format:web  # Auto-format & apply safe Biome fixes across web/, tests/, and scripts/
pnpm run test:e2e    # Isolated temp-dir MCP + headless Chrome end-to-end acceptance suite
```

> `pnpm run test:e2e` requires Chrome or Chromium (`CHROME_BIN` override supported), `ffmpeg`, and `unzip` on Linux/macOS.

See [CONTRIBUTING.md](CONTRIBUTING.md), [REQUIREMENTS.md](REQUIREMENTS.md), and [CHANGELOG.md](CHANGELOG.md) for contribution standards and requirement traceability.

---

## License

Released under the [MIT License](LICENSE).
