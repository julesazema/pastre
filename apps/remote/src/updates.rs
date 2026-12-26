//! Updates of this app (Windows): the signed installer of the last release, fetched in
//! the background and run when the user asks. The interface itself comes from the
//! computer, so it is always of the daemon's version.

#[cfg(windows)]
mod imp {
    use std::{sync::Mutex, time::Duration};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_updater::{Update, UpdaterExt};

    const EVERY: Duration = Duration::from_secs(6 * 60 * 60);

    #[derive(Default)]
    struct Ready(Mutex<Option<(Update, Vec<u8>)>>);

    pub fn start(app: &AppHandle) {
        app.manage(Ready::default());
        if cfg!(debug_assertions) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                if let Err(e) = look(&app).await {
                    eprintln!("Pastre: cannot look for updates: {e}");
                }
                tokio::time::sleep(EVERY).await;
            }
        });
    }

    async fn look(app: &AppHandle) -> tauri_plugin_updater::Result<()> {
        let Some(update) = app.updater()?.check().await? else { return Ok(()) };
        if ready(app).as_deref() == Some(update.version.as_str()) {
            return Ok(());
        }
        let bytes = update.download(|_, _| {}, || {}).await?; // checks the signature
        *app.state::<Ready>().0.lock().unwrap() = Some((update, bytes));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::tray::refresh(&handle));
        Ok(())
    }

    pub fn ready(app: &AppHandle) -> Option<String> {
        app.try_state::<Ready>()?.0.lock().unwrap().as_ref().map(|(u, _)| u.version.clone())
    }

    /// Runs the installer, which closes this app and opens the new one.
    pub fn install(app: &AppHandle) {
        let Some(state) = app.try_state::<Ready>() else { return };
        let failed = match state.0.lock().unwrap().as_ref() {
            Some((update, bytes)) => update.install(bytes).err(),
            None => None,
        };
        if let Some(e) = failed {
            crate::notify::show(app, None, "Pastre could not be updated", &e.to_string());
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use tauri::AppHandle;

    pub fn start(_: &AppHandle) {}
    pub fn ready(_: &AppHandle) -> Option<String> {
        None
    }
    pub fn install(_: &AppHandle) {}
}

pub use imp::*;
