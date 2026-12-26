//! Tray icon: how many sessions need you (as the page says), and a menu to jump to them.

use crate::Shell;
use serde::Deserialize;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};

pub const TRAY_ID: &str = "main";
const NORMAL: &[u8] = include_bytes!("../../desktop/src-tauri/icons/tray.png");
const ALERT: &[u8] = include_bytes!("../../desktop/src-tauri/icons/tray-alert.png");
const MAX_LISTED: usize = 10;

/// A session that needs the user.
#[derive(Clone, PartialEq, Deserialize)]
pub struct Waiting {
    pub id: String,
    pub label: String,
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::from_bytes(NORMAL)?)
        .tooltip("Pastre")
        .menu(&build_menu(app)?)
        // As Windows apps do: a click opens the window, a right click the menu.
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                crate::show_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => crate::show_main(app),
            "change" => crate::change_computer(app),
            "update" => crate::updates::install(app),
            "quit" => app.exit(0),
            other => {
                if let Some(session) = other.strip_prefix("session:") {
                    crate::open_session(app, Some(session));
                }
            }
        })
        .build(app)?;
    Ok(())
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let state = app.state::<Shell>();
    let waiting = state.waiting.lock().unwrap().clone();
    let update = crate::updates::ready(app);
    let item = |id: &str, text: &str, enabled| MenuItem::with_id(app, id, text, enabled, None::<&str>);
    let menu = Menu::new(app)?;
    menu.append(&item("show", "Show Pastre", true)?)?;
    if !waiting.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        for s in waiting.iter().take(MAX_LISTED) {
            // `&` marks a menu's shortcut letter.
            menu.append(&item(&format!("session:{}", s.id), &s.label.replace('&', "&&"), true)?)?;
        }
        if waiting.len() > MAX_LISTED {
            menu.append(&item("more", &format!("…and {} more", waiting.len() - MAX_LISTED), false)?)?;
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    if let Some(version) = update {
        menu.append(&item("update", &format!("Restart to update to {version}"), true)?)?;
    }
    menu.append(&item("change", "Connect to another computer…", true)?)?;
    menu.append(&item("quit", "Quit Pastre (sessions keep running)", true)?)?;
    Ok(menu)
}

/// Shows what `Shell` now holds.
pub fn refresh(app: &AppHandle) {
    let n = app.state::<Shell>().waiting.lock().unwrap().len();
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
        if let Ok(image) = Image::from_bytes(if n > 0 { ALERT } else { NORMAL }) {
            let _ = tray.set_icon(Some(image));
        }
        let _ = tray.set_tooltip(Some(match n {
            0 => "Pastre".to_string(),
            1 => "Pastre — 1 session needs you".to_string(),
            n => format!("Pastre — {n} sessions need you"),
        }));
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(&if n > 0 { format!("Pastre ({n})") } else { "Pastre".into() });
    }
}
