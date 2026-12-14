# 导演控制台

本地管理 AI 短片的剧情、人物、场景、分镜、生成批次和审片。修改都由 Agent 通过 MCP 完成；网页用来查看全片、逐版审查视频，并在 Agent 改动后自动刷新。

## 核心概念

- **批次（Batch）是生成和审查的单位。** 一次生成覆盖的多个镜头放进同一个批次，批内按生成顺序排列，在成片里可以不相邻。视频版本、批注、通过和选用都挂在批次上；每个镜头按自己的帧区间 `[from_frame, to_frame)` 从原片取用。
- **接力发生在批次之间。** 批次的 `after` 指向上游批次；上游有通过的版本后，`extract_batch_head` 取出它最后一帧作为本批次首帧。
- **一切皆轨道（Track）。** 剧情、场次、出场角色、参考图、音效、站位等都是轨道上的条目，内置用途由 `role` 区分（`story`、`scenes`、`cast`、`reference`，其余为 `free`）。`show_in_shot_detail` 的轨道会出现在镜头详情里。
- **整体校验、原子提交。** 每次提交是一组修改，作为一个修订保存；保存前检查全部引用，失败时项目保持原样。旧版项目在读取时自动升级，下一次写入时落盘。

## 启动

需要 Rust 1.89+、Node.js 22+ 和 FFmpeg（`ffmpeg`、`ffprobe`）。

```sh
npm ci
npm run build:web
cargo install --path .      # 安装 director_console 到 ~/.cargo/bin
director_console serve      # 打开 http://127.0.0.1:7356
```

项目默认保存在仓库的 `projects/`，可用 `--data-dir` 指定其他目录。Agent 接入方式见 [跨 Agent 接入指南](docs/agent-integration.md)，工作流程见 [Skill](skills/director_console/SKILL.md)。

## 网页

- **总览**：时间轴显示时间刻度、剧情与场次、分镜（含批次标记和转场）以及所有轨道。点镜头查看详情（所属批次与片段、视频、参考图、出场角色和资料卡片），点轨道条目、轨道名、批次或「角色」打开右侧详情。支持缩放、点刻度定位和方向键逐帧移动。
- **视频审查**：按镜序浏览，侧栏用色条标出各批次。打开批次后播放整条原片，镜头条可跳到各镜片段；点击画面后用 `←` `→` 逐帧移动，可框选画面写意见，标记通过或返工，并选用通过的版本。
- 正在写意见时若 Agent 更新了项目，网页不会刷新掉输入，而是提示「载入最新」。

## 检查

```sh
npm run check      # rustfmt、Clippy、Rust 测试（同时生成 web/generated 下的 TS 类型）和前端构建
npm run test:e2e   # 用临时目录、MCP 和无头 Chrome 跑端到端验收，结束后清理
```

`test:e2e` 需要 Chrome 或 Chromium（可用 `CHROME_BIN` 指定）、`ffmpeg` 和 `unzip`。`pre-commit` 执行格式、Clippy 和前端类型检查，`commit-msg` 执行 Conventional Commits 检查。能力与验收对应见 [需求对应表](REQUIREMENTS.md)。
