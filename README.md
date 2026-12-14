# 导演控制台 (`director_console`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.89%2B-orange.svg)](#安装与启动)
[![Platform](https://img.shields.io/badge/Platform-Linux_%7C_macOS_%7C_Windows-informational.svg)](#安装与启动)

**简体中文** | [English](README.en.md)

本地管理 AI 短片的剧情、人物、场景、分镜、生成批次与逐帧审片：Agent 通过 `stdio` MCP 执行原子写入，内嵌网页端用于全片时间轴浏览、批次审片与帧精确裁切，并在 Agent 修改后自动刷新。

---

## 核心特性

- **批次（Batch）为生成与审查单位**：一次生成覆盖多个镜头，批内按生成顺序排列（成片中可不相邻）；视频版本、框选批注、通过/返工与选用均挂在批次上，单镜按 `[from_frame, to_frame)` 精确取用，支持在审片页拖动推针微调区间。
- **首尾帧接力**：批次通过 `after` 指向上游批次；上游通过审查后，`extract_batch_head` 自动抽取最后一帧作为下游首帧。
- **一切皆轨道（Track）**：剧情、场次、出场角色、参考图、音效与自定义资料统一为轨道条目（内置角色 `story`、`scenes`、`cast`、`reference`，其余为 `free`）。
- **原子提交与并发锁**：每次提交是一组变更，统一规整、全量校验并推进 `revision`；旧版（v1）SQLite 文档读取时自动升级为 v2。
- **单二进制独立运行**：内置 SQLite（`rusqlite/bundled`）并直接内嵌构建后的前端资源，安装后无需依赖源码目录。

---

## 安装与启动

### 运行环境

- **Rust 1.89+**（从源码编译）
- **Node.js 22+** 与 **pnpm**（构建内嵌前端）
- **FFmpeg 5.1+**（需 `ffmpeg`、`ffprobe` 在 `PATH` 中）

### 快速开始

```sh
pnpm install --frozen-lockfile
pnpm run build:web
cargo install --path .          # 将单文件 director_console 安装到 ~/.cargo/bin
director_console serve          # 打开 http://127.0.0.1:7356
```

Agent 接入方式（Antigravity / Claude Code / Codex CLI / Claude Desktop）见 [跨 Agent 接入指南](docs/agent-integration.md)，工作流规范见 [Skill](skills/director_console/SKILL.md)。

---

## 日常使用与配置

### 网页端视图

- **总览（Overview）**：时间轴展示时间刻度、剧情、场次、分镜（含批次标记与转场）及所有自定义轨道；支持缩放、点击刻度定位、`Shift+左键` 将镜头并入/移出高亮批次、点击打开右侧详情与原图预览。
- **视频审查（Review）**：侧栏按镜序展示多轨批次色条与转场卡片；播放整条原片、镜头条跳转、`←`/`→` 逐帧与 `Shift+←`/`→` 24 帧跳步、推针裁切片段、框选画面批注、标记通过/返工、选用版本与删除废版。
- **输入保护**：写意见期间若 Agent 推进了修订，网页不会清空输入，而是提示「载入最新」。

### 数据目录与运行参数

默认数据目录解析顺序：

1. CLI 参数 `--data-dir <PATH>`
2. 环境变量 `DIRECTOR_DATA_DIR`
3. 当前工作目录下已存在的 `./projects`
4. 系统用户数据目录（Linux `~/.local/share/director_console/projects`、macOS `~/Library/Application Support/director_console/projects`、Windows `%LOCALAPPDATA%\director_console\projects`）

<details>
<summary>高级启动参数、卸载与常见问题</summary>

- **前端开发热调试**：运行 `director_console serve --web-dir web` 直接从本地 `web/` 目录读取前端文件，修改 TS 后执行 `pnpm run build:web` 刷新浏览器即可，无需重新编译 Rust。
- **自定义端口**：`director_console serve --port 8080`（服务始终仅绑定 `127.0.0.1` 并校验 `Host` / `Origin` / `Sec-Fetch-Site`）。
- **卸载**：执行 `cargo uninstall director_console`；如需清理本地项目数据，手动删除对应的数据目录即可。
- **FFmpeg 报错 `-fps_mode` 无法识别**：请升级至 FFmpeg 5.1 及以上版本（Ubuntu 24.04 默认自带 6.1）。

</details>

---

## 项目结构

```text
director_console/
├── build.rs                      # 零依赖构建脚本：将 web/ 静态资源内嵌进二进制
├── Cargo.toml                    # Rust 清单与版本号唯一事实源（SSOT）
├── src/
│   ├── main.rs                   # CLI 入口（serve / mcp）与运行时数据目录解析
│   ├── server.rs                 # 本机 HTTP 服务、安全中间件与审片接口
│   ├── mcp.rs                    # stdio JSON-RPC MCP 服务（19 个工具 + schema）
│   ├── media.rs                  # FFmpeg/FFprobe 探测、逐帧时间、缩略图、接力与交剪包
│   ├── library.rs                # 跨项目共享角色卡库
│   └── project/                  # v2 文档模型、原子变更、全量校验、v1->v2 迁移与单测
├── web/                          # 零打包原生 ES2022 TypeScript 前端 + ts-rs 生成类型
├── tests/                        # 自包含无头 Chrome + MCP 端到端验收测试
├── scripts/check-ssot.mjs        # 跨清单名称/版本/MCP 配置/CHANGELOG 一致性校验
├── skills/director_console/      # 跨平台 Agent Skill
└── docs/agent-integration.md     # 各 MCP 客户端接入说明
```

---

## 开发者命令

```sh
pnpm run check       # rustfmt、Clippy(-D warnings)、Biome、tsc、SSOT 校验、Rust 单测、ts-rs 零漂移校验与前端构建
pnpm run format:web  # 使用 Biome 自动格式化并修复 web/、tests/、scripts/
pnpm run test:e2e    # 使用临时目录、MCP 与无头 Chrome 运行端到端验收（结束后自动清理）
```

> `pnpm run test:e2e` 需要 Chrome/Chromium（可用 `CHROME_BIN` 指定）、`ffmpeg` 与 `unzip`（Linux/macOS）。

更多贡献流程、代码规范与需求验收对应关系请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)、[REQUIREMENTS.md](REQUIREMENTS.md) 与 [CHANGELOG.md](CHANGELOG.md)。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
