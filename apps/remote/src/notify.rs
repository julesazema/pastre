//! Desktop notifications that open their session when clicked.

use tauri::AppHandle;

/// `session` is what the page gets back on a click; none for a plain message.
#[cfg(windows)]
pub fn show(app: &AppHandle, session: Option<String>, title: &str, body: &str) {
    use tauri_winrt_notification::Toast;
    // Windows shows toasts of apps it knows by their Start menu shortcut, which
    // the installer makes: a build run in place borrows PowerShell's.
    let id = if cfg!(debug_assertions) { Toast::POWERSHELL_APP_ID } else { app.config().identifier.as_str() };
    let app = app.clone();
    let shown = Toast::new(id)
        .title(title)
        .text1(body)
        .on_activated(move |_| {
            let handle = app.clone();
            let session = session.clone();
            let _ = app.run_on_main_thread(move || crate::open_session(&handle, session.as_deref()));
            Ok(())
        })
        .show();
    if let Err(e) = shown {
        eprintln!("Pastre: notification failed: {e}");
    }
}

#[cfg(not(windows))]
pub fn show(app: &AppHandle, session: Option<String>, title: &str, body: &str) {
    let (app, title, body) = (app.clone(), title.to_string(), body.to_string());
    // Showing and waiting for a click block.
    std::thread::spawn(move || {
        let mut n = notify_rust::Notification::new();
        n.appname("Pastre").summary(&title).body(&body).action("default", "Open");
        match n.show() {
            Ok(handle) => handle.wait_for_action(|action| {
                if action == "default" {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || crate::open_session(&handle, session.as_deref()));
                }
            }),
            Err(e) => eprintln!("Pastre: notification failed: {e}"),
        }
    });
}
