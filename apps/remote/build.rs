fn main() {
    // Declared, so that no page may call them unless a capability says so.
    let commands = tauri_build::AppManifest::new().commands(&[
        "saved_address",
        "connect",
        "shell_notify",
        "shell_tray",
        "shell_close_to_tray",
        "shell_open_url",
        "shell_update",
        "shell_install_update",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("tauri-build failed");
}
