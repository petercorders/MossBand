fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "office_snapshot",
            "project_register",
            "project_unregister",
            "readiness",
            "worktree_create",
            "worktree_start",
            "editor_list",
            "editor_read",
            "editor_version",
            "editor_save",
            "terminal_attach",
            "terminal_start",
            "terminal_read",
            "terminal_activity",
            "terminal_write",
            "terminal_resize",
            "quit_check",
            "quit_unsaved",
            "quit_approve",
            "quit_cancel",
            "language_set",
        ]),
    ))
    .expect("build Mossband permissions");
}
