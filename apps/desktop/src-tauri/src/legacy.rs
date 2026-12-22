//! Moving over from AgentsHub, Pastre's name before 0.2, before anything opens:
//! - the app's folders (the window's saved settings, its web storage) are named
//!   after the app's identifier, which changed: they move to the new name;
//! - an AppImage installed by the old install script keeps its file, but its menu
//!   entry and icon take the new name.

use std::{fs, path::PathBuf};

const OLD_ID: &str = "dev.agentshub.desktop";
const NEW_ID: &str = "app.pastre.desktop";

pub(crate) fn user_dir(xdg: &str, home: &str) -> Option<PathBuf> {
    std::env::var_os(xdg)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(home)))
}

pub fn migrate() {
    for (xdg, home) in [("XDG_DATA_HOME", ".local/share"), ("XDG_CONFIG_HOME", ".config"), ("XDG_CACHE_HOME", ".cache")] {
        let Some(base) = user_dir(xdg, home) else { continue };
        let (old, new) = (base.join(OLD_ID), base.join(NEW_ID));
        if old.is_dir() && !new.exists() {
            if let Err(e) = fs::rename(&old, &new) {
                eprintln!("Pastre: could not move {} to {}: {e}", old.display(), new.display());
            }
        }
    }
    if std::env::var_os("APPIMAGE").is_some() {
        if let Some(data) = user_dir("XDG_DATA_HOME", ".local/share") {
            rename_menu_entry(&data);
        }
    }
}

/// The old install script's `agentshub.desktop` becomes `pastre.desktop` (same
/// AppImage file), with the new icon.
fn rename_menu_entry(data: &std::path::Path) {
    let apps = data.join("applications");
    let Ok(text) = fs::read_to_string(apps.join("agentshub.desktop")) else { return };
    let text = text
        .replace("Name=AgentsHub", "Name=Pastre")
        .replace("Icon=agentshub", "Icon=pastre")
        .replace("StartupWMClass=agentshub-desktop", "StartupWMClass=pastre-desktop");
    let icons = data.join("icons/hicolor/128x128/apps");
    let _ = fs::create_dir_all(&icons);
    let _ = fs::write(icons.join("pastre.png"), include_bytes!("../icons/128x128.png"));
    let _ = fs::remove_file(icons.join("agentshub.png"));
    if fs::write(apps.join("pastre.desktop"), text).is_ok() {
        let _ = fs::remove_file(apps.join("agentshub.desktop"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_menu_entry_takes_the_new_name() {
        let dir = std::env::temp_dir().join(format!("pastre-legacy-{}", uuid::Uuid::new_v4()));
        let apps = dir.join("applications");
        fs::create_dir_all(&apps).unwrap();
        fs::write(
            apps.join("agentshub.desktop"),
            "[Desktop Entry]\nName=AgentsHub\nExec=/home/u/.local/bin/AgentsHub.AppImage\nIcon=agentshub\nStartupWMClass=agentshub-desktop\n",
        )
        .unwrap();
        rename_menu_entry(&dir);
        let text = fs::read_to_string(apps.join("pastre.desktop")).unwrap();
        assert!(!apps.join("agentshub.desktop").exists());
        assert!(text.contains("Name=Pastre\n") && text.contains("Icon=pastre\n"), "{text}");
        assert!(text.contains("Exec=/home/u/.local/bin/AgentsHub.AppImage\n"), "the file stays: {text}");
        assert!(text.contains("StartupWMClass=pastre-desktop\n"));
        assert!(dir.join("icons/hicolor/128x128/apps/pastre.png").is_file());
        fs::remove_dir_all(&dir).unwrap();
    }
}
