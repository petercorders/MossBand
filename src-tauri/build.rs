fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "office_snapshot",
            "terminal_open",
            "terminal_read",
            "terminal_write",
            "terminal_resize",
            "terminal_close",
        ]),
    ))
    .expect("build Agent Office permissions");
}
