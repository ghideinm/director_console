# 导演控制台（director-console）

面向 AI 视频短片制作的本地导演台：**MCP 作为唯一写入入口**（管理剧本、分镜、批次接力、全轨道素材、角色卡库与交剪导出），**本地网页作为轻量只读查看器 + 实时批次审片台**（逐帧查看、画面框选批注、通过/返工、选用版本，并自动同步 Agent 写入的最新修订）。

## 核心设计（v2）

- **批次即生成与审查单位（`Batch`）**：一个批次可包含任意顺序、可不连续的多个分镜片段（`segments`）；原片版本、批注、通过与选用统一挂在批次上，交剪导出时各镜自动按片段区间切片。
- **批次间首尾帧接力（`after`）**：上游批次审核通过后，调用 `extract_batch_head` 精确抽取其尾帧作为下游批次首帧（`head_asset_id`）。
- **一切皆轨道（`Track`）**：剧情（`story`）、场次（`scenes`）、出场角色（`cast`）、参考图（`reference`）与自定义自由轨道（`free`）统一归入轨道模型；开启 `show_in_shot_detail` 的轨道会在镜头详情中自动聚合展示。
- **自动迁移（v1 → v2）**：读取旧版 SQLite 项目时自动内存升级到 v2，下次写入时落盘，不破坏原数据。

## 环境要求

- Rust 1.89+（`cargo`）
- Node.js 20+（编译前端 TypeScript 与运行浏览器 E2E）
- `ffmpeg` 与 `ffprobe`（用于逐帧时间索引、批次尾帧抽取、缩略图缓存）

## 构建与启动

```sh
# 1. 编译前端
npm install
./node_modules/.bin/tsc -p web/tsconfig.json

# 2. 构建并安装二进制
cargo install --path .

# 3. 启动本地只读查看与审片网页（默认端口 7356）
director-console serve --port 7356

# 4. 启动 stdio MCP 服务（供 Antigravity / Claude Code / Codex 等 Agent 接入）
director-console mcp
```

详见跨 Agent 接入指南：[`docs/agent-integration.md`](docs/agent-integration.md) 与 Skill 说明：[`skills/director-console/SKILL.md`](skills/director-console/SKILL.md)。

## 验证与测试

```sh
./node_modules/.bin/tsc -p web/tsconfig.json
cargo test
cargo clippy --all-targets -- -D warnings
CHROME_PATH=/usr/bin/google-chrome-stable node tests/e2e.mjs
```
