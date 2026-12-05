mod library;
mod mcp;
mod media;
mod project;
mod server;

use std::path::PathBuf;

use clap::{Parser, Subcommand};

use project::Store;

#[derive(Parser)]
#[command(
    version,
    about = "本地导演控制台：网页查看与审查，MCP 供 Agent 修改项目"
)]
struct Arguments {
    #[arg(long, global = true, default_value = concat!(env!("CARGO_MANIFEST_DIR"), "/projects"))]
    data_dir: PathBuf,
    #[command(subcommand)]
    command: Option<Action>,
}

#[derive(Subcommand)]
enum Action {
    /// 启动浏览器控制台（默认）
    Serve {
        #[arg(long, default_value_t = 7356)]
        port: u16,
    },
    /// 启动 stdio MCP 服务供 Agent 调用
    Mcp,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Arguments::parse();
    let store = Store::new(args.data_dir)?;
    match args.command.unwrap_or(Action::Serve { port: 7356 }) {
        Action::Serve { port } => server::serve(store, port).await,
        Action::Mcp => mcp::serve_stdio(&store),
    }
}
