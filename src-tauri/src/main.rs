#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use anyhow::{Context, Result};
use dm_server::LocalServer;
use tauri::{WebviewUrl, WebviewWindowBuilder, async_runtime};

fn main() -> Result<()> {
    let server = async_runtime::block_on(LocalServer::start(0))
        .context("could not start the desktop HTTP server")?;
    let url: tauri::Url = server.url().parse().context("invalid local server URL")?;
    let origin = url.origin();

    let app = tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("DoraMonitor")
                .inner_size(960.0, 640.0)
                .on_navigation(move |target| target.origin() == origin)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .context("could not initialize Tauri")?;

    let exit_code = app.run_return(|_, _| {});
    async_runtime::block_on(server.stop()).context("could not stop the desktop HTTP server")?;
    std::process::exit(exit_code);
}
