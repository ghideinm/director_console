# 需求对应表

| 能力 | 负责代码 | 验收 |
| --- | --- | --- |
| 项目文档 v2：批次、轨道、草稿与素材的数据模型，旧版自动升级 | [project.rs](src/project.rs)、[migrate.rs](src/project/migrate.rs) | [项目测试](src/project/tests.rs) 的旧文档升级；`DIRECTOR_MIGRATION_SAMPLES=<数据目录> cargo test -- --ignored` 用真实项目副本升级并校验 |
| 一组修改原子提交，整体规整与校验，修订号防止覆盖 | [change.rs](src/project/change.rs)、[validate.rs](src/project/validate.rs) | 项目测试覆盖合并补丁、删除后的悬空引用、批次区间与接力循环、过期修订、批次成员切换与镜头裁切区间 |
| Agent 通过 MCP 建项、写草稿、逐项修改、导入素材、管理角色卡库 | [mcp.rs](src/mcp.rs)、[library.rs](src/library.rs)、[草稿指南](src/draft-guide.md) | MCP 测试检查工具 schema 与草稿、补丁、冲突流程；[library.rs](src/library.rs) 单元测试覆盖角色卡 CRUD、导入关联与回写；[端到端测试](tests/e2e.mjs) 全程用 MCP 准备数据 |
| 批次即生成与审查单位，帧精确的片段区间与批次间首尾帧接力 | [media.rs](src/media.rs) | 端到端测试导入两版原片、抽取上游第 119 帧作为下游首帧 |
| 交剪包：每条选用原片一份，`edit-list.json` 记录各镜帧区间和媒体时间 | [media.rs](src/media.rs) | 端到端测试核对 ZIP 文件列表、S02 的 `[60, 120)` 与 `[2000, 4000)` ms 及原片字节 |
| 网页只读查看：总览时间轴、镜头详情、轨道与批次详情、原图预览与删图 | [overview.ts](web/modules/overview.ts)、[panel.ts](web/modules/panel.ts)、[references.ts](web/modules/references.ts) | 端到端测试核对轨道行、批次标记、镜头片段预览起点、详情面板和预览原图 |
| 网页审查：整条原片播放、逐帧与 24 帧跳步、推针裁切、框选批注、通过/选用/删版 | [review.ts](web/modules/review.ts)、[review-frames.ts](web/modules/review-frames.ts)、[review-pins.ts](web/modules/review-pins.ts)、[review-region.ts](web/modules/review-region.ts)、[server.rs](src/server.rs) | 端到端测试按镜头跳转、逐帧到第 62 帧、提交意见、通过并选用，再经 MCP 核对；项目测试覆盖 `toggle_shot_batch` 与 `set_batch_segments` |
| Agent 修改后网页自动刷新，写意见时不丢输入 | [app.ts](web/app.ts) | 端到端测试在输入意见时由 MCP 改名，确认提示并保留输入，之后总览自动显示新标题 |
| 前端类型与 Rust 模型一致 | [ts-rs 生成的类型](web/generated)、[model.ts](web/modules/model.ts) | `cargo test` 重新生成，`pnpm run check` 确认无差异后构建前端 |
| 任意位置项目目录与本地挂载：指定目录建项、通过目录或 `project.sqlite3` 路径挂载、移出列表不删文件 | [project.rs](src/project.rs)、[mcp.rs](src/mcp.rs)、[server.rs](src/server.rs)、[app.ts](web/app.ts) | [项目测试](src/project/tests.rs) 覆盖指定目录建项、文件/目录路径挂载、重复挂载更新路径与移出保留原文件；MCP 与服务单元测试校验接口；端到端测试验证网页端打开本地项目与移出列表 |
| 独立单二进制分发、本机访问安全防护与缓存策略 | [build.rs](build.rs)、[main.rs](src/main.rs)、[server.rs](src/server.rs)、[index.html](web/index.html) | 内嵌构建后前端（支持 `--web-dir` 调试覆盖）与运行时 `--data-dir`；[server.rs](src/server.rs) 单元测试校验 Host/Origin/`Sec-Fetch-Site` 与 `no-store`；端到端测试打开 `file://` 入口确认提示 |
| 代码风格、SSOT 一致性与提交规范 | [package.json](package.json)、[biome.json](biome.json)、[scripts/check-ssot.mjs](scripts/check-ssot.mjs)、[.husky](.husky) | `pnpm run check`；提交时执行 rustfmt、Clippy、Biome、tsc、SSOT、单元测试与 Conventional Commits |

新增行为先补这张表和验收条件，再实现。端到端测试使用独立临时目录，结束后自动清理。
