mod library;
mod mcp;
mod media;
mod project;
mod server;

use std::env;
use std::path::{Path, PathBuf};

use clap::{Parser, Subcommand};

use project::Store;

#[derive(Parser)]
#[command(
    version,
    about = "本地导演控制台：网页查看与审查，MCP 供 Agent 修改项目"
)]
struct Arguments {
    /// 项目与角色卡数据目录（未指定时依次使用 DIRECTOR_DATA_DIR、./projects 或用户数据目录）
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Action>,
}

#[derive(Subcommand)]
enum Action {
    /// 启动浏览器控制台（默认）
    Serve {
        #[arg(long, default_value_t = 7356)]
        port: u16,
        /// 从本地目录加载前端静态文件（开发调试用，默认使用内嵌资源）
        #[arg(long)]
        web_dir: Option<PathBuf>,
    },
    /// 启动 stdio MCP 服务供 Agent 调用
    Mcp,
}

fn resolve_data_dir(explicit: Option<PathBuf>) -> PathBuf {
    let env_dir = env::var_os("DIRECTOR_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    resolve_data_dir_with(
        explicit,
        env_dir,
        Path::new("projects").is_dir(),
        default_user_data_dir(),
    )
}

fn resolve_data_dir_with(
    explicit: Option<PathBuf>,
    env_dir: Option<PathBuf>,
    cwd_projects_exists: bool,
    user_data_dir: Option<PathBuf>,
) -> PathBuf {
    if let Some(dir) = explicit {
        return dir;
    }
    if let Some(dir) = env_dir {
        return dir;
    }
    if cwd_projects_exists {
        return PathBuf::from("projects");
    }
    user_data_dir.unwrap_or_else(|| PathBuf::from("projects"))
}

fn default_user_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(|base| {
                PathBuf::from(base)
                    .join("director_console")
                    .join("projects")
            })
            .or_else(|| {
                env::var_os("USERPROFILE")
                    .filter(|value| !value.is_empty())
                    .map(|home| {
                        PathBuf::from(home)
                            .join(".director_console")
                            .join("projects")
                    })
            })
    }
    #[cfg(target_os = "macos")]
    {
        env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(|home| {
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("director_console")
                    .join("projects")
            })
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        env::var_os("XDG_DATA_HOME")
            .filter(|value| !value.is_empty())
            .map(|base| {
                PathBuf::from(base)
                    .join("director_console")
                    .join("projects")
            })
            .or_else(|| {
                env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| {
                        PathBuf::from(home)
                            .join(".local")
                            .join("share")
                            .join("director_console")
                            .join("projects")
                    })
            })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Arguments::parse();
    let store = Store::new(resolve_data_dir(args.data_dir))?;
    match args.command.unwrap_or(Action::Serve {
        port: 7356,
        web_dir: None,
    }) {
        Action::Serve { port, web_dir } => server::serve(store, port, web_dir).await,
        Action::Mcp => mcp::serve_stdio(&store),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_data_dir_follows_precedence() {
        assert_eq!(
            resolve_data_dir_with(
                Some(PathBuf::from("/cli")),
                Some(PathBuf::from("/env")),
                true,
                Some(PathBuf::from("/user")),
            ),
            PathBuf::from("/cli")
        );
        assert_eq!(
            resolve_data_dir_with(
                None,
                Some(PathBuf::from("/env")),
                true,
                Some(PathBuf::from("/user")),
            ),
            PathBuf::from("/env")
        );
        assert_eq!(
            resolve_data_dir_with(None, None, true, Some(PathBuf::from("/user"))),
            PathBuf::from("projects")
        );
        assert_eq!(
            resolve_data_dir_with(None, None, false, Some(PathBuf::from("/user"))),
            PathBuf::from("/user")
        );
        assert_eq!(
            resolve_data_dir_with(None, None, false, None),
            PathBuf::from("projects")
        );
    }
}
