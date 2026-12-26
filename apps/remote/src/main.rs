//! Pastre on another computer (Windows): a window on the interface that the daemon of
//! the computer running the sessions serves over remote access (`pastred`'s `remote`).
//!
//! Nothing of the interface is here, so it is always of the daemon's version. The page
//! asks this shell, by a few commands kept simple enough not to change, for what a
//! browser lacks: notifications, the tray, staying open once closed. What they say is
//! decided by the page (`apps/desktop/src/web/shell.ts`).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod address;
mod config;
mod notify;
mod tray;
mod updates;

use config::Config;
use serde::Deserialize;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{
    ipc::CapabilityBuilder, webview::NewWindowResponse, AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

/// The first daemon whose page knows this shell.
const NEEDS: &str = "0.5";

pub struct Shell {
    config: Mutex<Config>,
    /// Origin the window may show, besides our own page.
    allowed: Mutex<Option<String>>,
    waiting: Mutex<Vec<tray::Waiting>>,
    close_to_tray: AtomicBool,
    /// Address of our own page (it differs between systems).
    home: OnceLock<Url>,
}

#[derive(Deserialize)]
struct About {
    app: String,
    version: String,
}

/// The computer connected to last; the page asks for one when there is none.
#[tauri::command]
fn saved_address(shell: tauri::State<Shell>) -> Option<String> {
    shell.config.lock().unwrap().address.clone()
}

/// Checks that Pastre answers at `address`, then shows its page.
#[tauri::command]
async fn connect(app: AppHandle, address: String) -> Result<(), String> {
    let url = address::parse(&address)?;
    let origin = address::origin(&url);
    let host = url.host_str().unwrap_or_default().to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let answer = client.get(format!("{origin}/api/about")).send().await.map_err(|e| {
        eprintln!("Pastre: {e:?}");
        format!("{host} does not answer. Is it on, with Tailscale connected on both computers?")
    })?;
    if answer.status().is_server_error() {
        return Err(format!("{host} answers, but Pastre is not running there."));
    }
    // An older daemon answers any path with its page.
    let about = answer.json::<About>().await.ok().filter(|a| a.app == "pastre");
    let Some(about) = about else {
        return Err(format!("{host} answers, but not with Pastre {NEEDS} or later: update Pastre there."));
    };
    eprintln!("Pastre: {origin} runs {}", about.version);

    let shell = app.state::<Shell>();
    if shell.allowed.lock().unwrap().as_deref() != Some(&origin) {
        let page = ["notify", "tray", "close-to-tray", "open-url", "update", "install-update"];
        let capability = page.iter().fold(
            CapabilityBuilder::new(format!("computer-{origin}")).local(false).window("main").remote(format!("{origin}/*")),
            |c, command| c.permission(format!("allow-shell-{command}")),
        );
        app.add_capability(capability).map_err(|e| e.to_string())?;
        *shell.allowed.lock().unwrap() = Some(origin.clone());
    }
    {
        let mut config = shell.config.lock().unwrap();
        config.address = Some(origin);
        config::save(&app, &config);
    }
    let window = app.get_webview_window("main").ok_or("no window")?;
    window.navigate(url).map_err(|e| e.to_string())
}

/// A click opens `session` (the page is told: `open_session`).
#[tauri::command]
fn shell_notify(app: AppHandle, session: String, title: String, body: String) {
    notify::show(&app, Some(session), &title, &body);
}

#[tauri::command]
fn shell_tray(app: AppHandle, waiting: Vec<tray::Waiting>) {
    let shell = app.state::<Shell>();
    let changed = std::mem::replace(&mut *shell.waiting.lock().unwrap(), waiting.clone()) != waiting;
    if changed {
        tray::refresh(&app);
    }
}

#[tauri::command]
fn shell_close_to_tray(shell: tauri::State<Shell>, enabled: bool) {
    shell.close_to_tray.store(enabled, Ordering::Relaxed);
}

/// Opens a web page (http or https only) in the default browser.
#[tauri::command]
fn shell_open_url(app: AppHandle, url: Url) {
    in_browser(&app, &url);
}

/// The version of this app ready to install, if any.
#[tauri::command]
fn shell_update(app: AppHandle) -> Option<String> {
    updates::ready(&app)
}

#[tauri::command]
fn shell_install_update(app: AppHandle) {
    updates::install(&app);
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Brings the window up, on `session` when there is one.
pub fn open_session(app: &AppHandle, session: Option<&str>) {
    show_main(app);
    if let (Some(session), Some(window)) = (session, app.get_webview_window("main")) {
        let detail = serde_json::json!({ "openSession": session });
        let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('pastre-shell', {{ detail: {detail} }}))"));
    }
}

/// Back to our own page, to type another address.
pub fn change_computer(app: &AppHandle) {
    let shell = app.state::<Shell>();
    shell.waiting.lock().unwrap().clear();
    tray::refresh(app);
    if let (Some(home), Some(window)) = (shell.home.get(), app.get_webview_window("main")) {
        let mut url = home.clone();
        url.set_fragment(Some("change"));
        let _ = window.navigate(url);
    }
    show_main(app);
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Computer".into())
}

fn is_home(url: &Url) -> bool {
    // http(s)://tauri.localhost on Windows, tauri://localhost elsewhere.
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

fn in_browser(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        if let Err(e) = app.opener().open_url(url.as_str(), None::<&str>) {
            eprintln!("Pastre: cannot open {url}: {e}");
        }
    }
}

fn create_window(app: &tauri::App) -> tauri::Result<()> {
    let about = serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "device": device_name() });
    let (links, pages) = (app.handle().clone(), app.handle().clone());
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Pastre")
        .inner_size(1280.0, 820.0)
        .min_inner_size(780.0, 400.0)
        // The page then knows it has this shell (platform.ts).
        .initialization_script(format!("window.__PASTRE_SHELL__ = Object.freeze({about});"))
        // Without it the page could not see what is dropped on it.
        .disable_drag_drop_handler()
        .enable_clipboard_access()
        // The window only shows Pastre: any other address goes to the browser.
        .on_navigation(move |url| {
            if is_home(url) || url.scheme() == "about" {
                return true;
            }
            let ours = pages.state::<Shell>().allowed.lock().unwrap().as_deref() == Some(&address::origin(url));
            if !ours {
                in_browser(&pages, url);
            }
            ours
        })
        .on_new_window(move |url, _| {
            in_browser(&links, &url);
            NewWindowResponse::Deny
        })
        .build()?;
    let _ = app.state::<Shell>().home.set(window.url()?);
    Ok(())
}

fn main() {
    let builder = tauri::Builder::default()
        // Must come first: a second launch shows the running window instead.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| show_main(app)))
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build());
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .setup(|app| {
            app.manage(Shell {
                config: Mutex::new(config::load(app.handle())),
                allowed: Mutex::default(),
                waiting: Mutex::default(),
                close_to_tray: AtomicBool::new(true),
                home: OnceLock::new(),
            });
            updates::start(app.handle());
            if let Err(e) = tray::create(app.handle()) {
                // Closing the window will then quit.
                eprintln!("Pastre: tray icon unavailable: {e}");
            }
            create_window(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            let WindowEvent::CloseRequested { api, .. } = event else { return };
            let app = window.app_handle();
            let shell = app.state::<Shell>();
            if !shell.close_to_tray.load(Ordering::Relaxed) || app.tray_by_id(tray::TRAY_ID).is_none() {
                return;
            }
            api.prevent_close();
            let _ = window.hide();
            let mut config = shell.config.lock().unwrap();
            if !config.tray_hint_shown {
                config.tray_hint_shown = true;
                config::save(app, &config);
                notify::show(
                    app,
                    None,
                    "Pastre is still running",
                    "You will hear when a session needs you. Reopen or quit Pastre from its tray icon.",
                );
            }
        })
        .invoke_handler(tauri::generate_handler![
            saved_address,
            connect,
            shell_notify,
            shell_tray,
            shell_close_to_tray,
            shell_open_url,
            shell_update,
            shell_install_update
        ])
        .run(tauri::generate_context!())
        .expect("error while starting Pastre");
}
