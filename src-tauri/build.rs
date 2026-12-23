fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "office_snapshot",
            "editor_list",
            "editor_read",
            "editor_version",
            "editor_save",
            "terminal_open",
            "terminal_read",
            "terminal_write",
            "terminal_resize",
            "terminal_close",
        ]),
    ))
    .expect("build Agent Office permissions");
}
