// Release builds on Windows would otherwise open a console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod install;
mod legacy;
mod notices;
mod notify;
mod rendering;
mod settings;
mod tray;
mod updates;

use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    legacy::migrate();
    install::prepare_daemon_binaries();
    rendering::choose(&settings::load(settings::config_path().as_deref()));
    let app = tauri::Builder::default()
        // Must come first: a second launch shows the running window instead.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| bridge::show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(bridge::Bridge::default())
        .setup(|app| {
            if let Err(e) = tray::create(app.handle()) {
                // No tray (e.g. no AppIndicator support): closing the window will quit.
                eprintln!("Pastre: tray icon unavailable: {e}");
            }
            app.state::<bridge::Bridge>().start(app.handle());
            rendering::started();
            rendering::watch_page(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let bridge = window.state::<bridge::Bridge>();
                if bridge.close_to_tray() && window.app_handle().tray_by_id("main").is_some() {
                    api.prevent_close();
                    let _ = window.hide();
                    bridge.tray_hint_once();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            bridge::subscribe,
            bridge::daemon_request,
            bridge::send_input,
            bridge::restart_daemon,
            bridge::set_visible_sessions,
            bridge::get_settings,
            bridge::set_settings,
            bridge::open_folder,
            bridge::open_url,
            bridge::open_file,
            bridge::reveal_file,
            updates::restart_app,
            rendering::rendering
        ])
        .build(tauri::generate_context!())
        .expect("error while starting Pastre");
    app.run(|_, event| {
        if let RunEvent::Exit = event {
            rendering::ended();
        }
    });
}
