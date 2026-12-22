//! Drawing without the graphics card, when it fails Pastre.
//!
//! WebKitGTK draws through the GPU. When another program fills the card's memory (a
//! local AI model, on NVIDIA), WebKit can no longer get its buffers and the app dies,
//! at every start while that program runs, where browsers fall back to drawing in
//! software. So the window is drawn by the processor (Mesa's llvmpipe) when Settings
//! say so, or after a run that did not end cleanly. Terminals then use xterm's DOM
//! renderer: WebGL through llvmpipe costs twice the CPU, the DOM about as much as the GPU.
//!
//! On NVIDIA, WebKit's DMABUF renderer, behind most of its crashes and blank windows
//! there, is always off.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Serialize;

/// Names the variables set for the app's own drawing (comma-separated), so that what
/// it starts (the daemon, so the sessions; files it opens) still uses the card.
const APP_ONLY: &str = "PASTRE_APP_ENV";
/// Set before a restart to draw this run in software (the window's page crashed).
const AFTER_CRASH: &str = "PASTRE_SOFTWARE_AFTER_CRASH";
const MESA_EGL: &str = "/usr/share/glvnd/egl_vendor.d/50_mesa.json";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    /// Settings → Window.
    Setting,
    /// The last run did not end cleanly.
    Crash,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Rendering {
    pub software: bool,
    pub why: Option<Why>,
}

static CHOSEN: OnceLock<Rendering> = OnceLock::new();

/// How this run draws; must run before GTK starts, as the variables are read then.
pub fn choose(settings: &crate::settings::AppSettings) {
    forget_last_choice();
    let crashed = std::env::var_os(AFTER_CRASH).is_some() || last_run_crashed();
    std::env::remove_var(AFTER_CRASH);
    let why = if !settings.gpu {
        Some(Why::Setting)
    } else if crashed {
        Some(Why::Crash)
    } else {
        None
    };
    let nvidia = Path::new("/proc/driver/nvidia/version").exists();
    let mut vars: Vec<(&str, &str)> = Vec::new();
    if nvidia || why.is_some() {
        vars.push(("WEBKIT_DISABLE_DMABUF_RENDERER", "1"));
    }
    if why.is_some() {
        vars.extend([
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ("WEBKIT_SKIA_ENABLE_CPU_RENDERING", "1"),
            ("LIBGL_ALWAYS_SOFTWARE", "1"),
        ]);
        // NVIDIA's own GL ignores the above: Mesa's, which has llvmpipe, is used instead.
        if nvidia && Path::new(MESA_EGL).is_file() {
            vars.extend([("__EGL_VENDOR_LIBRARY_FILENAMES", MESA_EGL), ("__GLX_VENDOR_LIBRARY_NAME", "mesa")]);
        }
    }
    // What the user set stays as it is (and reaches what the app starts).
    let set: Vec<&str> = vars
        .into_iter()
        .filter(|(key, _)| std::env::var_os(key).is_none())
        .map(|(key, value)| {
            std::env::set_var(key, value);
            key
        })
        .collect();
    if !set.is_empty() {
        std::env::set_var(APP_ONLY, set.join(","));
    }
    if why.is_some() {
        eprintln!("Pastre: drawing without the graphics card ({why:?})");
    }
    let _ = CHOSEN.set(Rendering { software: why.is_some(), why });
}

/// A restarted app inherits the variables its last run set: taken for the user's own,
/// they would keep it in software whatever Settings say.
fn forget_last_choice() {
    for key in pastre_protocol::client::app_only_env() {
        std::env::remove_var(key);
    }
}

pub fn chosen() -> Rendering {
    CHOSEN.get().copied().unwrap_or(Rendering { software: false, why: None })
}

/// Takes the app's own drawing variables out of a program it starts.
pub fn for_child(cmd: &mut std::process::Command) -> &mut std::process::Command {
    for key in pastre_protocol::client::app_only_env() {
        cmd.env_remove(key);
    }
    cmd
}

/// Where a running app notes its pid. The runtime directory is emptied at logout,
/// so a session ended or a computer shut down with Pastre open is no crash. Not in
/// development builds, which `tauri dev` kills at every rebuild, unless asked.
fn marker() -> Option<PathBuf> {
    if cfg!(debug_assertions) && std::env::var_os("PASTRE_CRASH_CHECK").is_none() {
        return None;
    }
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|d| !d.is_empty())
        .map(|d| PathBuf::from(d).join("app.pastre.desktop.running"))
}

fn last_run_crashed() -> bool {
    let Some(path) = marker() else { return false };
    let Ok(text) = std::fs::read_to_string(&path) else { return false };
    let Ok(pid) = text.trim().parse::<u32>() else { return false };
    // Still running: this is a second launch, which shows that one's window.
    !same_program(pid)
}

fn same_program(pid: u32) -> bool {
    let comm = |p: &str| std::fs::read(format!("/proc/{p}/comm")).ok();
    comm(&pid.to_string()).is_some_and(|c| Some(c) == comm("self"))
}

/// The app is up (the single instance is this one): noted until it ends cleanly.
pub fn started() {
    if let Some(path) = marker() {
        let _ = std::fs::write(path, std::process::id().to_string());
    }
}

/// The app quits, or restarts (into an update, or after its page crashed).
pub fn ended() {
    if let Some(path) = marker() {
        let _ = std::fs::remove_file(path);
    }
}

/// The window's page process died (it draws the whole window). Drawn on the card, the
/// app restarts without it; already in software, the page is loaded again, three
/// times a minute at most.
#[cfg(target_os = "linux")]
pub fn watch_page(app: &tauri::AppHandle) {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use tauri::Manager;
    use webkit2gtk::{WebViewExt, WebProcessTerminationReason as Reason};

    let Some(window) = app.get_webview_window("main") else { return };
    let app = app.clone();
    let _ = window.with_webview(move |webview| {
        let crashes = Mutex::new(Vec::<Instant>::new());
        webview.inner().connect_web_process_terminated(move |view, reason| {
            if !matches!(reason, Reason::Crashed | Reason::ExceededMemoryLimit) {
                return;
            }
            eprintln!("Pastre: the window's page stopped ({reason:?})");
            if !chosen().software {
                std::env::set_var(AFTER_CRASH, "1");
                ended();
                app.restart();
            }
            let mut recent = crashes.lock().unwrap();
            recent.retain(|at| at.elapsed() < Duration::from_secs(60));
            if recent.len() < 3 {
                recent.push(Instant::now());
                view.reload();
            }
        });
    });
}

#[cfg(not(target_os = "linux"))]
pub fn watch_page(_app: &tauri::AppHandle) {}

#[tauri::command]
pub fn rendering() -> Rendering {
    chosen()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_running_program_is_not_a_crash() {
        assert!(same_program(std::process::id()));
        assert!(!same_program(u32::MAX - 1));
    }

    #[test]
    fn a_restart_forgets_the_last_choice_but_not_the_users() {
        std::env::set_var("PASTRE_TEST_OURS", "1");
        std::env::set_var("PASTRE_TEST_USERS", "1");
        std::env::set_var(APP_ONLY, "PASTRE_TEST_OURS");
        forget_last_choice();
        assert!(std::env::var_os("PASTRE_TEST_OURS").is_none());
        assert!(std::env::var_os(APP_ONLY).is_none());
        assert!(std::env::var_os("PASTRE_TEST_USERS").is_some());
    }
}
