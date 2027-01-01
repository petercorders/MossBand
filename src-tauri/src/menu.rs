//! The menu bar in the language of the window. The page chooses the language and sends the words, so
//! every sentence stays in src/text.ts. Until it does, the menu of the window library is there.

use crate::stuck::Notice;
use serde::Deserialize;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem as Item, Submenu},
    AppHandle, Wry,
};

#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};

pub const QUIT: &str = "office-quit";
pub const UPDATE: &str = "office-update";
/// Followed by what the page keeps as its choice.
pub const LANGUAGE: &str = "language-";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Words {
    about: String,
    check_for_updates: String,
    language: String,
    system_language: String,
    korean: String,
    english: String,
    services: String,
    hide: String,
    hide_others: String,
    quit: String,
    file: String,
    close_window: String,
    edit: String,
    undo: String,
    redo: String,
    cut: String,
    copy: String,
    paste: String,
    select_all: String,
    view: String,
    full_screen: String,
    window: String,
    minimize: String,
    zoom: String,
    help: String,
    /// The title of the window that asks for a folder.
    pub pick_folder: String,
    /// What a later start says when this app does not answer it.
    pub stuck: Notice,
}

/// The same items as the menu of the window library, and the languages.
pub fn build(app: &AppHandle, choice: &str, words: &Words) -> tauri::Result<Menu<Wry>> {
    let package = app.package_info();
    #[cfg(target_os = "macos")]
    let about = AboutMetadata {
        name: Some(package.name.clone()),
        version: Some(package.version.to_string()),
        ..Default::default()
    };
    let language = |id: &str, name: &str| {
        CheckMenuItem::with_id(
            app,
            format!("{LANGUAGE}{id}"),
            name,
            true,
            choice == id,
            None::<&str>,
        )
    };
    let line = || Item::separator(app);
    #[cfg(any(target_os = "linux", windows))]
    return Menu::with_items(
        app,
        &[&Submenu::with_items(
            app,
            &package.name,
            true,
            &[
                &Submenu::with_items(
                    app,
                    &words.language,
                    true,
                    &[
                        &language("system", &words.system_language)?,
                        &line()?,
                        &language("ko", &words.korean)?,
                        &language("en", &words.english)?,
                    ],
                )?,
                &line()?,
                #[cfg(windows)]
                &MenuItem::with_id(app, UPDATE, &words.check_for_updates, true, None::<&str>)?,
                &quit(app, &words.quit)?,
            ],
        )?],
    );
    #[cfg(target_os = "macos")]
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                &package.name,
                true,
                &[
                    &Item::about(app, Some(&words.about), Some(about))?,
                    &MenuItem::with_id(app, UPDATE, &words.check_for_updates, true, None::<&str>)?,
                    &line()?,
                    &Submenu::with_items(
                        app,
                        &words.language,
                        true,
                        &[
                            &language("system", &words.system_language)?,
                            &line()?,
                            &language("ko", &words.korean)?,
                            &language("en", &words.english)?,
                        ],
                    )?,
                    &line()?,
                    &Item::services(app, Some(&words.services))?,
                    &line()?,
                    &Item::hide(app, Some(&words.hide))?,
                    &Item::hide_others(app, Some(&words.hide_others))?,
                    &line()?,
                    &quit(app, &words.quit)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                &words.file,
                true,
                &[&Item::close_window(app, Some(&words.close_window))?],
            )?,
            &Submenu::with_items(
                app,
                &words.edit,
                true,
                &[
                    &Item::undo(app, Some(&words.undo))?,
                    &Item::redo(app, Some(&words.redo))?,
                    &line()?,
                    &Item::cut(app, Some(&words.cut))?,
                    &Item::copy(app, Some(&words.copy))?,
                    &Item::paste(app, Some(&words.paste))?,
                    &Item::select_all(app, Some(&words.select_all))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                &words.view,
                true,
                &[&Item::fullscreen(app, Some(&words.full_screen))?],
            )?,
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                &words.window,
                true,
                &[
                    &Item::minimize(app, Some(&words.minimize))?,
                    &Item::maximize(app, Some(&words.zoom))?,
                    &line()?,
                    &Item::close_window(app, Some(&words.close_window))?,
                ],
            )?,
            &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, &words.help, true, &[])?,
        ],
    )
}

/// The app menu's Quit goes through the same questions as closing the window.
pub fn quit(app: &AppHandle, name: &str) -> tauri::Result<MenuItem<Wry>> {
    #[cfg(target_os = "macos")]
    let shortcut = Some("CmdOrCtrl+Q");
    // Ctrl+Q is terminal input on Linux and Windows.
    #[cfg(any(target_os = "linux", windows))]
    let shortcut = None::<&str>;
    MenuItem::with_id(app, QUIT, name, true, shortcut)
}

#[cfg(any(target_os = "linux", windows))]
pub fn initial(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    Menu::with_items(
        app,
        &[&Submenu::with_items(
            app,
            &app.package_info().name,
            true,
            &[&quit(app, "Quit Mossband")?],
        )?],
    )
}
