# 首版需求对应表

| 需求 | 入口与负责代码 | 验收 |
| --- | --- | --- |
| R1 一键生成并编辑剧情、人设、场景、分镜 | [网页草稿](web/app.ts)、[草稿生成](src/draft.rs)和[结构化输出约束](src/draft/schema.json)。[项目](src/project.rs)保存原始梗概，校验镜头所引用的场次、出场人物和素材。 | 用新梗概创建临时项目并点击生成，核对场次、镜头和人物关联。修改一镜的动作并保存，重开后核对。无效人物引用由[项目测试](src/project/tests.rs)覆盖。 |
| R2 用图和临时声音预演 | [浏览器预演](web/modules/preview.ts)按项目帧率安排画面和 Web Audio，项目存储以镜头 ID 和帧偏移锚定音轨。[素材](src/media.rs)负责文件暂存、探测和挂接。 | 给不同镜头导入参考图和声音，其中一段声音跨镜。播放中确认切镜、音频起点和叠加。重排镜头后确认声音跟随原镜头。锚点回归由[项目测试](src/project/tests.rs)覆盖。 |
| R3 导入视频逐镜审查和交剪 | [网页审查](web/modules/review.ts)、[项目](src/project.rs)的视频版本和时间点批注、[素材导出](src/media.rs)。[本地服务](src/server.rs)提供分段读取以跳播视频和下载 ZIP。 | 给一镜导入两版，对 v01 在具体时间批注并标为返工，通过并选用 v02。重开检查两版状态，点击批注跳转，ZIP 包含所选版本及镜序清单。 |
| R4 控制台与 Agent 共用项目 | [CLI](src/main.rs)输出单镜制作包并可导入、更新。[本地服务](src/server.rs)通过同一项目层处理网页操作，项目目录含 SQLite 数据库和媒体。 | 网页编辑后用 CLI 读取该镜，用 CLI 导入一版视频再到网页审查。基于过期修订写入会失败，[项目测试](src/project/tests.rs)验证状态完整保留。 |
| R5 Rust 风格和提交规范 | [npm 脚本](package.json)、[依赖锁](package-lock.json)、[Rust 提交检查](.husky/pre-commit)、[提交信息检查](.husky/commit-msg)和 [Conventional Commits 配置](commitlint.config.mjs)。 | 运行 `npm run check`。通过 Git 提交分别验证自由格式消息被拒绝、`feat: ...` 可提交。 |
| R6 像原分镜 HTML 一样总览全片、缩放时间轴和逐镜检查 | [总览界面](web/modules/overview.ts)与[多轨时间轴布局](web/style.css)使用项目数据、计划帧数、音轨起点及实际音频时长。 | 核对总时长、参考图、出场人物和交叠声音。用按钮、滑块和 `Ctrl` 滚轮缩放，确认时间位置稳定，按镜号定位，再从视频审查轨打开对应版本。「全览」恢复整片宽度。 |
| R7 用独立的临时项目端到端验收并自动清理 | [端到端测试](tests/e2e.mjs)驱动实际浏览器，[测试运行器](tests/browser.mjs)管理本机临时服务与浏览器。 | 运行 `npm run test:e2e`，确认导入、播放、审查和导出通过。运行结束后，测试目录被移除，默认项目库不受影响。 |
| R8 按总览、预演和审查拆分前端 | [入口](web/app.ts)负责项目状态与页面切换，从 R2、R3、R6 的前端模块调用对应功能。[本地服务](src/server.rs)提供编译后的模块。 | TypeScript 构建成功，端到端测试覆盖三个页面之间的切换和现有工作流程。 |
| R9 在当前页查看同镜的参考图 | [参考图模块](web/modules/references.ts)为总览与镜头侧栏显示缩略图和全尺寸预览，支持切换同镜素材。 | [浏览器验收](tests/e2e.mjs)从总览轨、总览详情、预演及审查侧栏打开参考图，核对原图解码、上一张／下一张及 Esc 关闭。 |
| R10 正常进入本地控制台 | [入口页面](web/index.html)在 `file://` 显示服务链接。[本地服务](src/server.rs)为网页和脚本设置 `no-store`，避免混用不同版本。 | [浏览器验收](tests/e2e.mjs)打开本地入口文件，核对提示和默认服务地址。通过隔离 HTTP 实例确认前端缓存策略及项目流程。 |
| R11 把多镜放进同一生成批次并按段设置首尾帧接力 | [生成批次编辑器](web/modules/generation.ts)、[总览批次轨](web/modules/overview.ts)、[项目数据和校验](src/project.rs)、[单镜 CLI](src/main.rs)。 | [浏览器验收](tests/e2e.mjs)切换共用原片与分段生成，开启和解除接力，指定参考图，重开后核对批次与接力轨。[Rust 测试](src/project/tests.rs)覆盖跨剪辑顺序接力、素材类型及帧区间校验。 |
| R12 从总览添加项目自己的命名轨道并按镜头标注 | [轨道编辑器](web/modules/custom-tracks.ts)管理名称和标注，[总览](web/modules/overview.ts)按当前镜序和时长绘制，[项目数据](src/project.rs)按项目保存轨道。 | [浏览器验收](tests/e2e.mjs)在总览创建轨道、刷新确认持久化并编辑标注。[Rust 测试](src/project/tests.rs)覆盖旧项目、项目隔离和无效镜头关联。 |

[Cargo 依赖](Cargo.toml)随以上职责引入。Axum、Tokio 与 Tower 服务支持本地路由和媒体跳播，rusqlite 支持跨入口持久化和事务，Serde 支持草稿与项目 JSON，Clap 支持 R4，ZIP 支持 R3。临时文件用于草稿隔离、流式导入和打包，UUID 用于镜头外关联对象和素材身份，libc 用于终止超时的草稿生成进程组。
