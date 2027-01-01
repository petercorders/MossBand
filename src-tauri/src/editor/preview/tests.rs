use super::*;
use crate::editor::{list, read};
use crate::test_support::symlink;
use std::fs;

fn checkout() -> (tempfile::TempDir, std::path::PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().canonicalize().unwrap().join("worktree");
    fs::create_dir(&path).unwrap();
    (temp, path)
}

#[test]
fn image_response_keeps_original_bytes_after_little_endian_cost() {
    let (_temp, path) = checkout();
    let root = Root::fixture(&path);
    let png = include_bytes!("../../../icons/icon.png");
    let name = "preview.PNG";
    fs::write(path.join(name), png).unwrap();
    let result = image(root, name).unwrap();
    assert_eq!(&result[..4], &(512u32 * 512).to_le_bytes());
    assert_eq!(&result[4..8], &(png.len() as u32).to_le_bytes());
    assert_eq!(raster::cost(Format::Png, &result[8..]), Ok(512 * 512));
    let text = "<svg viewBox=\"0 0 5 5\"/>";
    fs::write(path.join("source.svg"), text).unwrap();
    let source = image(root, "source.svg").unwrap();
    assert_eq!(&source[..4], &[0; 4]);
    assert_eq!(&source[8..], text.as_bytes());
    assert_eq!(read(root, "source.svg").unwrap().text, text);
}

#[test]
fn png_secondary_compressed_streams_do_not_reach_the_decoder() {
    let (_temp, path) = checkout();
    let clean = png(1, 1);
    let mut data = clean.clone();
    data.splice(33..33, *b"\0\0\0\x04iCCPx\0\0x\0\0\0\0");
    fs::write(path.join("profile.png"), &data).unwrap();
    let response = image(Root::fixture(&path), "profile.png").unwrap();
    assert_eq!(&response[4..8], &(data.len() as u32).to_le_bytes());
    assert_eq!(&response[8..], clean);
}

#[test]
fn links_and_images_stay_in_the_checkout() {
    let (temp, path) = checkout();
    let root = Root::fixture(&path);
    let outside = temp.path().join("outside.svg");
    fs::write(&outside, "<svg/>").unwrap();
    symlink(&outside, path.join("leaf.svg")).unwrap();
    symlink(temp.path(), path.join("folder")).unwrap();
    fs::create_dir(path.join("inside")).unwrap();
    fs::write(path.join(".env.svg"), "<svg/>").unwrap();
    fs::write(path.join("token.svg"), "<svg/>").unwrap();
    fs::write(path.join("secrets.svg"), "<svg/>").unwrap();
    fs::write(path.join("id_rsa.svg"), "<svg/>").unwrap();
    fs::create_dir(path.join("credentials")).unwrap();
    fs::write(path.join("credentials/note.svg"), "<svg/>").unwrap();
    fs::write(temp.path().join("original.svg"), "<svg/>").unwrap();
    fs::hard_link(temp.path().join("original.svg"), path.join("hard.svg")).unwrap();
    for name in [
        "../outside.svg",
        "inside/../../outside.svg",
        outside.to_str().unwrap(),
        "leaf.svg",
        "folder/outside.svg",
        "hard.svg",
        ".env.svg",
        "token.svg",
        "ſecrets.svg",
        "id_rſa.svg",
        "credentialſ/note.svg",
    ] {
        assert_eq!(
            image(root, name).unwrap_err().code,
            Code::FileBlocked,
            "{name}"
        );
        assert_eq!(
            read(root, name).unwrap_err().code,
            Code::FileBlocked,
            "{name}"
        );
    }
    fs::write(path.join("note.md"), "<svg/>").unwrap();
    assert_eq!(image(root, "note.md").unwrap_err().code, Code::FileBlocked);
}

#[test]
fn replacing_the_directory_during_read_drops_the_response() {
    let (temp, path) = checkout();
    let root = Root::fixture(&path);
    let folder = path.join("images");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("a.svg"), "<svg/>").unwrap();
    let result = read_image(root, "images/a.svg", || {
        let moved = fs::rename(&folder, temp.path().join("moved"));
        // Windows does not let a folder that is being read be swapped for another.
        if cfg!(windows) {
            assert!(moved.is_err());
        } else {
            moved.unwrap();
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("a.svg"), "<svg/>").unwrap();
        }
    });
    if cfg!(windows) {
        assert!(result.is_ok());
    } else {
        assert_eq!(result.unwrap_err().code, Code::FileChanged);
    }
}

#[test]
fn replacing_the_file_with_a_symlink_during_read_drops_the_response() {
    let (temp, path) = checkout();
    let original = path.join("a.svg");
    let outside = temp.path().join("outside.svg");
    fs::write(&original, "<svg/>").unwrap();
    fs::write(&outside, "<svg width='25'/>").unwrap();
    let result = read_image(Root::fixture(&path), "a.svg", || {
        fs::rename(&original, path.join("moved.svg")).unwrap();
        symlink(&outside, &original).unwrap();
    });
    assert_eq!(result.unwrap_err().code, Code::FileChanged);
}

#[test]
fn raster_listing_allows_larger_files_and_svg_preview_has_its_own_cap() {
    let (_temp, path) = checkout();
    let root = Root::fixture(&path);
    for (name, limit) in [("a.JPG", 8 << 20), ("b.svg", 1 << 20), ("c.txt", 1 << 20)] {
        let file = fs::File::create(path.join(name)).unwrap();
        file.set_len(limit).unwrap();
        assert_eq!(list(root, "").unwrap().entries.len(), 1);
        file.set_len(limit + 1).unwrap();
        assert!(list(root, "").unwrap().entries.is_empty());
        if name != "c.txt" {
            assert_eq!(image(root, name).unwrap_err().code, Code::FileTooLarge);
        }
        assert_eq!(read(root, name).unwrap_err().code, Code::FileTooLarge);
    }
    let svg = fs::File::create(path.join("large.svg")).unwrap();
    svg.set_len((256 << 10) + 1).unwrap();
    assert_eq!(
        image(root, "large.svg").unwrap_err().code,
        Code::FileTooLarge
    );
}

#[test]
fn web_links_accept_only_explicit_http_urls_without_credentials() {
    assert_eq!(
        web_url("HTTPS://Example.org/%ED%95%9C%EA%B8%80")
            .unwrap()
            .as_str(),
        "https://example.org/%ED%95%9C%EA%B8%80"
    );
    assert_eq!(
        web_url("http://example.org/?x=a@b#top").unwrap().host_str(),
        Some("example.org")
    );
    for invalid in [
        "file:///tmp/report",
        "javascript://example.org/",
        "data:text/html,hello",
        "ftp://example.org",
        "mailto:help",
        "https:///path",
        "https:example.org",
        "https:example.org://other",
        "//example.org",
        " https://example.org",
        "https://user:pass@127.0.0.1",
        "https://@example.org",
        "https://example.org\\@host",
        "https://exam\nple.org",
        "-a Example",
        &format!("https://example.org/{}", "a".repeat(8192)),
    ] {
        assert_eq!(web_url(invalid), Err(Code::FileBlocked), "{invalid}");
    }
}

fn png(width: u32, height: u32) -> Vec<u8> {
    // Header-only fixtures exercise resource preflight, without decoding.
    let mut data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    data.extend(width.to_be_bytes());
    data.extend(height.to_be_bytes());
    data.extend([0; 9]);
    data.extend(b"\0\0\0\0IDAT\0\0\0\0\0\0\0\0IEND\0\0\0\0");
    data
}

#[test]
fn png_limits_sides_area_and_animation() {
    use raster::cost;
    assert_eq!(cost(Format::Png, &png(8192, 2048)), Ok(16 << 20));
    for (w, h) in [(8193, 1), (1, 8193), (4096, 4097), (u32::MAX, u32::MAX)] {
        assert_eq!(cost(Format::Png, &png(w, h)), Err(Code::FileTooLarge));
    }
    assert_eq!(cost(Format::Png, &png(0, 1)), Err(Code::FileBlocked));
    let mut deep_samples = png(8192, 2048);
    deep_samples[24] = 16;
    assert_eq!(cost(Format::Png, &deep_samples), Ok(32 << 20));
    let mut animated = png(4, 5);
    let mut chunks = b"\0\0\0\x08acTL\0\0\0\x01\0\0\0\0\0\0\0\0".to_vec();
    chunks.extend(b"\0\0\0\x1afcTL\0\0\0\0\0\0\0\x04\0\0\0\x05");
    chunks.extend([0; 18]);
    animated.splice(33..33, chunks);
    assert_eq!(cost(Format::Png, &animated), Ok(20));
    animated[44] = 2; // Declared count and frame headers disagree.
    assert_eq!(cost(Format::Png, &animated), Err(Code::FileBlocked));
    animated[44] = 1;
    animated[68] = 5; // Frame wider than the canvas.
    assert_eq!(cost(Format::Png, &animated), Err(Code::FileBlocked));
}

fn jpeg() -> Vec<u8> {
    b"\xff\xd8\xff\xc2\0\x0b\x08\0\x02\0\x03\x01\x01\x11\0\xff\xda\0\x02\xff\0\xff\xd0\xff\xda\0\x02\xff\xd9".to_vec()
}

#[test]
fn jpeg_checks_frame_size_and_rejects_size_changes() {
    let mut data = jpeg();
    assert_eq!(raster::cost(Format::Jpeg, &data), Ok(6));
    data[9] = 0x40;
    assert_eq!(raster::cost(Format::Jpeg, &data), Err(Code::FileTooLarge));
    for marker in [0xc0, 0xdc] {
        let mut data = jpeg();
        data.splice(27..27, [0xff, marker, 0, 7, 8, 0, 1, 0, 1]);
        assert_eq!(raster::cost(Format::Jpeg, &data), Err(Code::FileBlocked));
    }
}

fn gif(width: u16, height: u16, frames: usize) -> Vec<u8> {
    let mut data = b"GIF89a".to_vec();
    data.extend(width.to_le_bytes());
    data.extend(height.to_le_bytes());
    data.extend(b"\x80\0\0\0\0\0\xff\xff\xff");
    for _ in 0..frames {
        data.extend(b"!\xf9\x04\x01\0\0\0\0,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0");
    }
    data.push(0x3b);
    data
}

#[test]
fn gif_budgets_full_canvases_and_checks_each_rectangle() {
    use raster::cost;
    assert_eq!(cost(Format::Gif, &gif(3, 2, 2)), Ok(12));
    for data in [gif(8193, 1, 1), gif(4096, 4096, 3), gif(1, 1, 129)] {
        assert_eq!(cost(Format::Gif, &data), Err(Code::FileTooLarge));
    }
    let mut data = gif(1, 1, 1);
    data[28] = 1; // Nonzero x offset leaves the frame outside its canvas.
    assert_eq!(cost(Format::Gif, &data), Err(Code::FileBlocked));
}

fn webp(chunks: &[u8]) -> Vec<u8> {
    let mut data = b"RIFF".to_vec();
    data.extend((chunks.len() as u32 + 4).to_le_bytes());
    data.extend(b"WEBP");
    data.extend(chunks);
    data
}

const VP8: &[u8] = b"VP8 \x0a\0\0\0\0\0\0\x9d\x01\x2a\x03\0\x02\0";
const VP8L: &[u8] = b"VP8L\x05\0\0\0\x2f\x02\x40\0\0\0";
const VP8X: &[u8] = b"VP8X\x0a\0\0\0\x02\0\0\0\x02\0\0\x01\0\0";

#[test]
fn webp_checks_lossy_lossless_and_nested_frame_sizes() {
    use raster::cost;
    for chunk in [VP8, VP8L] {
        assert_eq!(cost(Format::Webp, &webp(chunk)), Ok(6));
    }
    let mut oversized = webp(VP8);
    oversized[27] = 0x40;
    assert_eq!(cost(Format::Webp, &oversized), Err(Code::FileTooLarge));
    let mut anim = VP8X.to_vec();
    anim.extend(b"ANIM\x06\0\0\0\0\0\0\0\0\0");
    anim.extend(b"ANMF\x1e\0\0\0\0\0\0\0\0\0\x02\0\0\x01\0\0\0\0\0\0");
    anim.extend(VP8L);
    assert_eq!(cost(Format::Webp, &webp(&anim)), Ok(6));
    anim[65] = 3; // The compressed stream disagrees with the frame rectangle.
    assert_eq!(cost(Format::Webp, &webp(&anim)), Err(Code::FileBlocked));
}

#[test]
fn mismatched_types_and_truncated_containers_are_blocked() {
    for (format, bytes) in [
        (Format::Jpeg, jpeg()),
        (Format::Png, png(4, 5)),
        (Format::Gif, gif(4, 5, 2)),
        (Format::Webp, webp(VP8L)),
    ] {
        assert!(raster::cost(format, &bytes).is_ok());
        assert!(raster::cost(format, b"<svg onload='alert(1)'/>").is_err());
        for end in 0..bytes.len() {
            assert!(raster::cost(format, &bytes[..end]).is_err(), "prefix {end}");
        }
    }
    let mut malicious = png(1, 1);
    malicious[33..37].fill(0xff);
    assert!(raster::cost(Format::Png, &malicious).is_err());
}
