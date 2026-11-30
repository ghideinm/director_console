# 导演控制台

本地管理剧情、人物、场景、分镜和逐镜审查。从梗概生成可编辑草稿，给分镜配参考图和临时声音，导入逐镜视频后留批注、选片，再把选中的素材和镜序清单交给剪辑软件。

## 启动

需要 Rust（含 rustfmt 和 Clippy）、Node.js / npm、FFmpeg 的 `ffprobe`。一键出草稿还需要已登录并可调用的 Codex CLI。Linux 上实测通过。当前工作目录若已配好项目本地 npm，可用 `./.tools/bin/npm` 运行下面的 npm 命令。

```sh
npm ci
npm run build:web
cargo run -- serve
```

打开 [导演控制台](http://127.0.0.1:7356)。默认项目存放在仓库下的 `projects/`，各项目拥有自己的 SQLite 文件和素材目录。通过 `--data-dir` 可以指定另一个项目目录，通过 `serve --port 7357` 可以换端口。服务监听本机地址。

## 从剧情到交剪

1. 新建项目，填入一段剧情，点「生成整套草稿」。生成时会将当前剧情提交给 Codex CLI。生成后的场次、角色、地点和镜头可以继续添加和编辑。
2. 在「总览」查看全片镜序。场次、参考图、视频审查、临时声音和人物出场使用同一条时间轴。可以用 `−`、`+` 或滑块缩放，鼠标停在时间轴上也可按住 `Ctrl` 滚动缩放。「全览」恢复整片。按镜号定位后，可在下方播放最新版本，或点击「打开审查」直接进入该版本。
3. 选镜头导入参考图。点总览参考轨或镜头详情中的缩略图，可在原页放大查看。同镜有多张图时，用左右方向键或「上一张」「下一张」切换。切到「有声预演」可导入音轨，设定相对当前镜头的起点。临时音轨可以延续至下一镜，移动镜头时音轨随镜头移动。
4. 把生成好的 MP4 或 WebM 导入对应镜头。暂停到要反馈的位置，按具体版本记录意见、标记返工或通过。通过的版本可以选用，再下载剪辑 ZIP。
5. ZIP 内的 `edit-list.json` 记录镜序、计划时长、选用版本及实际素材时长。

首版导入支持 JPG、PNG、WebP 图片，WAV、MP3、M4A、OGG 音频和 MP4、WebM 视频。单文件上限 512 MB。浏览器播放还取决于视频编码，推荐 H.264 / AAC 的 MP4。

## Agent 按镜读取与返工

```sh
cargo run -- list
cargo run -- show <项目ID> --shot S01
cargo run -- import <项目ID> --revision <当前修订> --kind video --shot S01 /path/to/result.mp4
```

单镜输出包含分镜要求、对应人物与场景、素材的绝对路径、所有视频版本和各版批注。Agent 据此制作并运行外部工作流，结果可在控制台或通过上述命令导回。同一个项目的网页与 CLI 共用修订号。读取全项目可省略 `--shot`，用 `cargo run -- apply --help` 查看修订入口。

## 检查

```sh
npm run check
npm run test:e2e
```

`pre-commit` 执行 Rustfmt 与 Clippy，`commit-msg` 执行 Conventional Commits 检查。各项功能、源码与验收步骤见 [需求对应表](REQUIREMENTS.md)。

`test:e2e` 需要 Node.js 22 或更新版本、Chrome 或 Chromium，以及 `ffmpeg`、`ffprobe` 和 `unzip`。可用 `CHROME_BIN` 指定浏览器可执行文件。它用随机本机端口和系统临时目录运行浏览器、项目和媒体，测试结束自动清理。测试用固定草稿数据验收总览、预演、逐镜审查和导出，可离线运行。

手动验收可以用 `cargo run -- --data-dir test-output/projects serve --port 7357` 启动独立实例。测试项目、临时素材和浏览器截图放在 `test-output/`，验收结束后清理该目录。
