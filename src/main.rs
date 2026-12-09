use std::env;
use std::net::SocketAddr;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use tokio::net::TcpListener;

use vscope::config::{DEFAULT_RUNTIME_HOST, resolve_runtime_paths, runtime_server_port};
use vscope::core::RuntimeCore;
use vscope::device_setup::write_device_setup;
use vscope::persistence::Persistence;
use vscope::serial::DeviceManager;
use vscope::server::build_router;

#[derive(Debug, Parser)]
#[command(
    name = "vscope",
    version,
    about = "Local daemon and browser UI for vscope-capable devices."
)]
struct Cli {
    /// Override the persisted server port for this run.
    #[arg(short = 'p', long = "port", value_parser = parse_port)]
    port: Option<u16>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Write the matching firmware sources into ./vscope.
    DeviceSetup {
        /// Overwrite existing files in ./vscope.
        #[arg(long)]
        force: bool,
    },
}

fn parse_port(raw: &str) -> Result<u16, String> {
    let port: u16 = raw.parse().map_err(|_| format!("Invalid port: {raw}"))?;
    if port == 0 {
        return Err(format!("Invalid port: {raw}"));
    }
    Ok(port)
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::DeviceSetup { force }) => run_device_setup(force),
        None => run_daemon(cli.port).await,
    }
}

fn run_device_setup(force: bool) -> ExitCode {
    let cwd = match env::current_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: failed to determine current directory: {err}");
            return ExitCode::FAILURE;
        }
    };

    match write_device_setup(&cwd, force) {
        Ok(dir) => {
            println!("Wrote {}", dir.display());
            println!("See {}", dir.join("guide.md").display());
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run_daemon(port_override: Option<u16>) -> ExitCode {
    let version = env!("CARGO_PKG_VERSION");
    let paths = resolve_runtime_paths();
    println!("vscope {version}");
    println!("Data:    {}", paths.data_dir.display());

    let persistence = match Persistence::open(&paths.database_path) {
        Ok(p) => p,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    let serial = DeviceManager::system();
    let core = match RuntimeCore::start(persistence, serial).await {
        Ok(c) => c,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    let port = runtime_server_port(port_override, &core.app().settings);
    let addr: SocketAddr = match format!("{DEFAULT_RUNTIME_HOST}:{port}").parse() {
        Ok(addr) => addr,
        Err(err) => {
            eprintln!("error: invalid bind address: {err}");
            let _ = core.shutdown().await;
            return ExitCode::FAILURE;
        }
    };

    let listener = match TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("error: failed to bind {addr}: {err}");
            let _ = core.shutdown().await;
            return ExitCode::FAILURE;
        }
    };

    let bound_addr = listener.local_addr().unwrap_or(addr);
    let base_url = format!("http://{bound_addr}");
    println!("Runtime: {base_url}");
    println!("MCP:     {base_url}/mcp");

    let router = build_router(core.clone(), version);
    let server = axum::serve(listener, router).with_graceful_shutdown(shutdown_signal());

    let exit = match server.await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: server failed: {err}");
            ExitCode::FAILURE
        }
    };

    if let Err(err) = core.shutdown().await {
        eprintln!("warning: shutdown cleanup failed: {err}");
    }

    exit
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}
