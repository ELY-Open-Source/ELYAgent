#![deny(clippy::disallowed_methods)]

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use ely::text;

#[derive(Parser)]
#[command(name = "ely", version, about = text::CLI_ABOUT)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    #[command(about = text::CLI_UP)]
    Up,
    #[command(about = text::CLI_LINK)]
    Link {
        #[command(subcommand)]
        via: Link,
    },
    #[command(about = text::CLI_CHECK)]
    Check {
        #[arg(help = text::ARG_AGENT)]
        agent: String,
    },
    #[command(about = text::CLI_ASK)]
    Ask {
        #[arg(help = text::ARG_ROLE)]
        role: String,
    },
    #[command(about = text::CLI_WAIT)]
    Wait {
        #[arg(help = text::ARG_TICKET)]
        ticket: String,
    },
    #[command(about = text::CLI_TASKS)]
    Tasks {
        #[arg(help = text::ARG_PATH)]
        path: PathBuf,
    },
    #[command(about = text::CLI_MCP)]
    Mcp,
}

#[derive(Subcommand)]
enum Link {
    #[command(about = text::CLI_LINK_CLOUDFLARE)]
    Cloudflare {
        #[arg(help = text::ARG_URL)]
        url: String,
        #[arg(help = text::ARG_CODE)]
        code: String,
    },
    #[command(about = text::CLI_LINK_TAILSCALE)]
    Tailscale,
}

fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Up => ely::up::run(),
        Command::Link { via: Link::Cloudflare { url, code } } => ely::link::cli_cloudflare(&url, &code),
        Command::Link { via: Link::Tailscale } => ely::link::cli_tailscale(),
        Command::Check { agent } => ely::check::cli(&agent),
        Command::Ask { role } => ely::ask::ask(&role),
        Command::Wait { ticket } => ely::ask::wait(&ticket),
        Command::Tasks { path } => ely::ask::tasks(&path),
        Command::Mcp => {
            tracing_subscriber::fmt().with_ansi(false).with_writer(std::io::stderr).init();
            ely::mcp::serve::serve()
        }
    }
}
