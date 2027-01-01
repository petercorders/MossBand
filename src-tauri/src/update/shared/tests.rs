//! The signed files here were made with a key that was thrown away; only its public half is kept.
use super::*;
use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

const KEY: &str = include_str!("../../../fixtures/update/public-key.txt");
const LATEST: &str = include_str!("../../../fixtures/update/latest.json");
const INSTALLER: &[u8] =
    include_bytes!("../../../fixtures/update/Mossband-1.2.3-windows-x64-setup.exe");
const X64: &str = "windows-x86_64";

fn running(version: &str) -> tauri::App<MockRuntime> {
    let mut context = mock_context(noop_assets());
    context.package_info_mut().version = version.parse().unwrap();
    context.config_mut().plugins.0.insert(
        "updater".into(),
        serde_json::json!({
            "pubkey": KEY.trim(),
            "endpoints": ["https://github.com/petercorders/MossBand/releases/latest/download/latest.json"],
            "requireSignedVersion": true,
        }),
    );
    mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap()
}

fn latest() -> Value {
    serde_json::from_str(LATEST).unwrap()
}

fn read(version: &str, manifest: Value) -> Result<Option<Update>, Failure> {
    let app = running(version);
    read_release(app.updater_builder(), &Origin::GitHub, manifest, X64)
}

fn refused(manifest: Value) -> Failure {
    read("1.0.0", manifest)
        .err()
        .expect("the release list is refused")
}

#[test]
fn offers_the_signed_windows_installer() {
    let update = read("1.0.0", latest()).unwrap().expect("a newer release");
    assert_eq!(update.version, "1.2.3");
    assert!(update
        .download_url
        .path()
        .ends_with("windows-x64-setup.exe"));
    assert_eq!(update.verify(INSTALLER).ok(), Some(()));
    assert!(update.verify(b"another installer").is_err());
}

#[test]
fn offers_nothing_that_is_not_newer() {
    assert!(read("1.2.3", latest()).unwrap().is_none());
    assert!(read("2.0.0", latest()).unwrap().is_none());
}

#[test]
fn refuses_a_wrong_signature() {
    for field in ["signature", "metadataSignature"] {
        let mut manifest = latest();
        let other = manifest["platforms"]["windows-aarch64"][field].clone();
        manifest["platforms"][X64][field] = other;
        assert_eq!(refused(manifest), Failure::Signature, "{field}");
    }
    // The notes are signed with the entry.
    let mut manifest = latest();
    manifest["localizedNotes"]["en"] = "Something else.".into();
    assert_eq!(refused(manifest), Failure::Signature);
}

#[test]
fn refuses_the_entry_of_another_platform() {
    let mut manifest = latest();
    manifest["platforms"][X64] = manifest["platforms"]["windows-aarch64"].clone();
    assert_eq!(refused(manifest), Failure::Address);
    // Even with the address of this platform, its signed entry names the other one.
    let mut manifest = latest();
    let url = manifest["platforms"][X64]["url"].clone();
    manifest["platforms"][X64] = manifest["platforms"]["windows-aarch64"].clone();
    manifest["platforms"][X64]["url"] = url;
    assert_eq!(refused(manifest), Failure::Signature);
    // An entry under a more particular name must not be downloaded in place of the checked one.
    let mut manifest = latest();
    let mut other = manifest["platforms"]["windows-aarch64"].clone();
    other["url"] = "https://example.com/other-setup.exe".into();
    manifest["platforms"]["windows-x86_64-nsis"] = other;
    let update = read("1.0.0", manifest).unwrap().expect("a newer release");
    assert!(update
        .download_url
        .path()
        .ends_with("windows-x64-setup.exe"));
}

#[test]
fn a_file_changed_after_the_download_is_not_started() {
    let update = read("1.0.0", latest()).unwrap().expect("a newer release");
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("setup.exe");
    fs::write(&file, INSTALLER).unwrap();
    let held = hold_verified(&file, &update).unwrap();
    // On Windows nobody can change the checked file while it is held.
    #[cfg(windows)]
    {
        assert!(fs::write(&file, b"changed").is_err());
        assert!(fs::remove_file(&file).is_err());
        assert!(fs::rename(&file, directory.path().join("moved")).is_err());
        assert_eq!(fs::read(&file).unwrap(), INSTALLER);
    }
    drop(held);
    fs::write(&file, [INSTALLER, b"."].concat()).unwrap();
    assert_eq!(
        hold_verified(&file, &update).err(),
        Some(Failure::Signature)
    );
}

#[test]
fn the_release_check_takes_a_windows_entry_and_installer() {
    let directory = tempfile::tempdir().unwrap();
    let manifest = directory.path().join("latest.json");
    let installer = directory
        .path()
        .join("Mossband-1.2.3-windows-x64-setup.exe");
    fs::write(&manifest, LATEST).unwrap();
    fs::write(&installer, INSTALLER).unwrap();
    let check = |target: &str| {
        // The release script runs the build of the version it publishes.
        let app = running("1.2.3");
        check_files(app.updater_builder(), &manifest, &installer, target)
    };
    assert_eq!(check(X64), Ok(()));
    assert_eq!(check("windows-aarch64"), Err(Failure::Address));
    assert_eq!(check("linux-x86_64"), Err(Failure::Release));
    fs::write(&installer, b"changed").unwrap();
    assert_eq!(check(X64), Err(Failure::Signature));
}
