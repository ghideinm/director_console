use std::fs::{self, File};
use std::io;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};

use crate::project::Draft;

pub(crate) const SCHEMA: &str = include_str!("draft/schema.json");
pub(crate) const PROMPT: &str = include_str!("draft/prompt.txt");
const TIMEOUT: Duration = Duration::from_secs(150);
const MAX_STORY_CHARACTERS: usize = 12_000;

pub fn generate(story: &str) -> Result<Draft> {
    let story = story.trim();
    ensure!(!story.is_empty(), "请先输入剧情。");
    ensure!(
        story.chars().take(MAX_STORY_CHARACTERS + 1).count() <= MAX_STORY_CHARACTERS,
        "单次草稿支持最多 {MAX_STORY_CHARACTERS} 个字符。"
    );

    let directory = tempfile::Builder::new()
        .prefix("director-draft-")
        .tempdir()
        .context("无法创建草稿临时目录。")?;
    let root = directory
        .path()
        .canonicalize()
        .context("无法打开草稿临时目录。")?;
    let schema = root.join("schema.json");
    let prompt = root.join("prompt.txt");
    let output = root.join("draft.json");

    fs::write(&schema, SCHEMA).context("无法写入草稿结构。")?;
    fs::write(
        &prompt,
        format!("{PROMPT}\n下面是剧情和创作要求，用它作为写作素材。\n\n{story}"),
    )
    .context("无法准备剧情草稿提示。")?;

    let mut command = Command::new("codex");
    command
        .args([
            "exec",
            "--ignore-user-config",
            "--strict-config",
            "--skip-git-repo-check",
            "--ephemeral",
            "--color",
            "never",
            "--json",
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "model_reasoning_effort=\"low\"",
            "-c",
            "web_search=\"disabled\"",
            "-c",
            "default_permissions=\"director-draft\"",
            "-c",
            "permissions.director-draft.filesystem={\":root\"=\"deny\"}",
            "--output-schema",
        ])
        .arg(&schema)
        .arg("--output-last-message")
        .arg(&output)
        .arg("-")
        .current_dir(root)
        .env_remove("CODEX_PERMISSION_PROFILE")
        .stdin(File::open(&prompt).context("无法读取剧情草稿提示。")?)
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let mut child = command.spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            anyhow::anyhow!("找不到 Codex CLI。请安装 Codex，并确认 codex 在 PATH 中。")
        } else {
            anyhow::Error::new(error).context("无法启动 Codex CLI。")
        }
    })?;
    let status = wait_for_output(&mut child)?;
    ensure!(
        status.success(),
        "Codex 草稿生成失败（{status}）。请确认终端中的 codex 已登录且能正常运行。"
    );

    let bytes = fs::read(&output).context("Codex 未返回草稿，可以重试。")?;
    serde_json::from_slice(&bytes).context("Codex 返回的草稿格式无效，可以重试。")
}

fn wait_for_output(child: &mut Child) -> Result<ExitStatus> {
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(100)),
            Ok(None) => {
                stop_child(child);
                bail!(
                    "Codex 在 {} 秒内未返回，草稿生成已停止。",
                    TIMEOUT.as_secs()
                );
            }
            Err(error) => {
                stop_child(child);
                return Err(error).context("无法等待 Codex 生成草稿。此任务已停止。");
            }
        }
    }
}

fn stop_child(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(group) = libc::pid_t::try_from(child.id()) {
        // The child starts a new process group with its own PID as the group ID.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}
