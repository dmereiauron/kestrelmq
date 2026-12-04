use clap::Parser;
use kestrelmq_cli::config::{Cli, Commands, ResolvedListenConfig};
use kestrelmq_cli::tunnel::{run_tunnel_loop, TunnelClientOptions};
use std::process::ExitCode;
use tokio::sync::watch;

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();

    match cli.command {
        Commands::Listen(args) => {
            let config = match ResolvedListenConfig::from_args(&args) {
                Ok(cfg) => cfg,
                Err(err) => {
                    eprintln!("Error: {err}");
                    return ExitCode::from(2);
                }
            };

            let (shutdown_tx, shutdown_rx) = watch::channel(false);
            tokio::spawn(async move {
                wait_for_shutdown_signal().await;
                let _ = shutdown_tx.send(true);
            });

            match run_tunnel_loop(config, TunnelClientOptions::default(), shutdown_rx, None).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("Error: {err}");
                    ExitCode::from(1)
                }
            }
        }
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = sigterm.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
