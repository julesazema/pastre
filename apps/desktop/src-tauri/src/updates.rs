//! How this copy of Pastre was installed, which the bridge tells the daemon: it
//! runs the updates (pastred's updates.rs) and needs to know which release file
//! fits, and where an AppImage lives.

use pastre_protocol::{InstallKind, Installation};
use std::path::Path;
use tauri::{utils::config::BundleType, AppHandle};

pub fn installation() -> Installation {
    Installation {
        kind: install_kind(),
        appimage: std::env::var_os("APPIMAGE").map(Into::into),
        app_version: crate::install::VERSION.to_string(),
    }
}

fn install_kind() -> InstallKind {
    if std::env::var_os("APPIMAGE").is_some() {
        return InstallKind::Appimage;
    }
    match tauri::utils::platform::bundle_type() {
        Some(BundleType::AppImage) => InstallKind::Appimage,
        Some(BundleType::Deb) if owned_by_pacman() => InstallKind::Aur,
        Some(BundleType::Deb) => InstallKind::Deb,
        _ => InstallKind::Dev,
    }
}

/// The Arch package installs the .deb's files with pacman.
fn owned_by_pacman() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    Path::new("/var/lib/pacman/local").is_dir()
        && std::process::Command::new("pacman")
            .args(["-Qqo"])
            .arg(&exe)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
}

/// Starts the app again, into the version an update installed.
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    crate::rendering::ended();
    app.restart();
}
