//! Bounded, allocation-free preflight of the fields that determine decoded
//! size. Leave compressed data, checksums and final format validation to the
//! system image decoder. Reject unsupported containers and ambiguous sizes.
use super::Format;
use crate::fault::Code::{self, FileBlocked, FileTooLarge};

type Checked<T> = Result<T, Code>;
type Size = (u32, u32);

pub(super) fn cost(format: Format, bytes: &[u8]) -> Checked<u32> {
    match format {
        Format::Png => png(bytes),
        Format::Jpeg => jpeg(bytes),
        Format::Gif => gif(bytes),
        Format::Webp => webp(bytes),
        Format::Svg => Ok(0),
    }
}

fn pixels((width, height): Size, frames: u32) -> Checked<u32> {
    if width == 0 || height == 0 || frames == 0 {
        return Err(FileBlocked);
    }
    if width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024 || frames > 128 {
        return Err(FileTooLarge);
    }
    // A decoder may retain one full-size canvas per frame, even for tiny deltas.
    let total = width * height * frames;
    if total > 32 * 1024 * 1024 {
        return Err(FileTooLarge);
    }
    Ok(total)
}

fn frame((width, height): Size, (x, y): Size, (w, h): Size) -> Checked<()> {
    if w == 0 || h == 0 || w > width || h > height || x > width - w || y > height - h {
        return Err(FileBlocked);
    }
    Ok(())
}

fn take<'a>(bytes: &mut &'a [u8], len: usize) -> Checked<&'a [u8]> {
    bytes.split_off(..len).ok_or(FileBlocked)
}

fn array<const N: usize>(bytes: &mut &[u8]) -> Checked<[u8; N]> {
    take(bytes, N)?.try_into().map_err(|_| FileBlocked)
}

fn png(mut bytes: &[u8]) -> Checked<u32> {
    fn pair(bytes: &mut &[u8]) -> Checked<Size> {
        Ok((
            u32::from_be_bytes(array(bytes)?),
            u32::from_be_bytes(array(bytes)?),
        ))
    }

    if take(&mut bytes, 16)? != b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" {
        return Err(FileBlocked);
    }
    let size = pair(&mut bytes)?;
    pixels(size, 1)?;
    let [depth] = array(&mut bytes)?;
    let channels = if depth == 16 { 2 } else { 1 };
    take(&mut bytes, 8)?; // Rest of IHDR and its CRC.
    let mut data = false;
    let mut poster = false;
    let mut declared = None;
    let mut frames = 0;
    loop {
        let len = u32::from_be_bytes(array(&mut bytes)?) as usize;
        let kind = take(&mut bytes, 4)?;
        let mut chunk = take(&mut bytes, len)?;
        take(&mut bytes, 4)?; // CRC
        match kind {
            b"acTL" if declared.is_none() && !data && len == 8 => {
                let count = u32::from_be_bytes(array(&mut chunk)?);
                pixels(size, count.checked_mul(channels).ok_or(FileTooLarge)?)?;
                declared = Some(count);
            }
            b"fcTL" if declared.is_some() && len == 26 => {
                take(&mut chunk, 4)?; // Sequence number
                let rect = pair(&mut chunk)?;
                frame(size, pair(&mut chunk)?, rect)?;
                frames += 1;
            }
            b"fdAT" if frames > 0 => (),
            b"IDAT" => {
                data = true;
                poster |= frames == 0;
            }
            b"IEND" if len == 0 && bytes.is_empty() && data && declared.unwrap_or(0) == frames => {
                // Sixteen-bit samples can use twice the storage per canvas.
                return pixels(size, (frames + u32::from(poster)) * channels);
            }
            b"IHDR" | b"acTL" | b"fcTL" | b"fdAT" | b"IEND" => return Err(FileBlocked),
            _ => (),
        }
    }
}

// Only called after png() validated the entire chunk layout. In particular,
// ICC profiles and textual metadata can carry secondary compressed streams
// unrelated to the pixel budget. Keep only chunks needed to paint the image.
pub(super) fn strip_png_metadata(bytes: &mut Vec<u8>, header: usize) {
    let mut read = header + 33;
    let mut write = read;
    while read < bytes.len() {
        let len = u32::from_be_bytes(bytes[read..read + 4].try_into().unwrap()) as usize;
        let end = read + 12 + len;
        let kind = &bytes[read + 4..read + 8];
        if matches!(
            (kind, len),
            (b"PLTE" | b"tRNS", 0..=768)
                | (b"sRGB", 1)
                | (b"gAMA", 4)
                | (b"cHRM", 32)
                | (b"pHYs", 9)
                | (b"acTL" | b"fcTL" | b"fdAT" | b"IDAT" | b"IEND", _)
        ) {
            bytes.copy_within(read..end, write);
            write += end - read;
        }
        read = end;
    }
    bytes.truncate(write);
}

fn jpeg(mut bytes: &[u8]) -> Checked<u32> {
    if take(&mut bytes, 2)? != b"\xff\xd8" {
        return Err(FileBlocked);
    }
    let mut size = None;
    let mut scans = 0;
    loop {
        if scans > 0 {
            let skip = bytes.iter().position(|b| *b == 0xff).ok_or(FileBlocked)?;
            bytes = &bytes[skip..];
        }
        if array::<1>(&mut bytes)? != [0xff] {
            return Err(FileBlocked);
        }
        while bytes.first() == Some(&0xff) {
            bytes = &bytes[1..];
        }
        let [marker] = array(&mut bytes)?;
        match marker {
            0 | 0xd0..=0xd7 if scans > 0 => continue, // Stuffed byte or restart.
            0xd9 if scans > 0 && bytes.is_empty() => return size.ok_or(FileBlocked),
            0xc0..=0xc2 if size.is_none() => (),
            0xc4 | 0xda | 0xdb | 0xdd | 0xe0..=0xef | 0xfe => (),
            _ => return Err(FileBlocked), // No second frame or late height change.
        }
        let len = u16::from_be_bytes(array(&mut bytes)?) as usize;
        let mut segment = take(&mut bytes, len.checked_sub(2).ok_or(FileBlocked)?)?;
        if matches!(marker, 0xc0..=0xc2) {
            if array::<1>(&mut segment)? != [8] {
                return Err(FileBlocked);
            }
            let height = u16::from_be_bytes(array(&mut segment)?);
            let width = u16::from_be_bytes(array(&mut segment)?);
            if !matches!(array(&mut segment)?, [1..=4]) {
                return Err(FileBlocked);
            }
            size = Some(pixels((width.into(), height.into()), 1)?);
        } else if marker == 0xda {
            scans += 1;
            if scans > 64 || size.is_none() {
                return Err(FileBlocked);
            }
        }
    }
}

fn gif(mut bytes: &[u8]) -> Checked<u32> {
    fn pair(bytes: &mut &[u8]) -> Checked<Size> {
        Ok((
            u16::from_le_bytes(array(bytes)?) as u32,
            u16::from_le_bytes(array(bytes)?) as u32,
        ))
    }
    fn palette(bytes: &mut &[u8], packed: u8) -> Checked<()> {
        if packed & 0x80 != 0 {
            take(bytes, 6 << (packed & 7))?;
        }
        Ok(())
    }

    if !matches!(take(&mut bytes, 6)?, b"GIF87a" | b"GIF89a") {
        return Err(FileBlocked);
    }
    let size = pair(&mut bytes)?;
    pixels(size, 1)?;
    let [packed, _, _] = array(&mut bytes)?;
    palette(&mut bytes, packed)?;
    let mut frames = 0;
    loop {
        match array(&mut bytes)? {
            [0x3b] if bytes.is_empty() => return pixels(size, frames),
            [0x21] if matches!(array(&mut bytes)?, [0xf9 | 0xfe | 0xff]) => (),
            [0x2c] => {
                frame(size, pair(&mut bytes)?, pair(&mut bytes)?)?;
                frames += 1;
                let [packed] = array(&mut bytes)?;
                palette(&mut bytes, packed)?;
                take(&mut bytes, 1)?; // LZW code size
            }
            _ => return Err(FileBlocked),
        }
        loop {
            let [len] = array(&mut bytes)?;
            if len == 0 {
                break;
            }
            take(&mut bytes, len.into())?;
        }
    }
}

fn webp(mut bytes: &[u8]) -> Checked<u32> {
    fn chunk<'a>(bytes: &mut &'a [u8]) -> Checked<(&'a [u8], &'a [u8])> {
        let kind = take(bytes, 4)?;
        let len = u32::from_le_bytes(array(bytes)?) as usize;
        let body = take(bytes, len)?;
        take(bytes, len % 2)?;
        Ok((kind, body))
    }
    fn le24(bytes: &mut &[u8]) -> Checked<u32> {
        let [a, b, c] = array(bytes)?;
        Ok(u32::from_le_bytes([a, b, c, 0]))
    }
    fn dimensions(bytes: &mut &[u8]) -> Checked<Size> {
        Ok((le24(bytes)? + 1, le24(bytes)? + 1))
    }
    fn bitstream(kind: &[u8], mut data: &[u8]) -> Checked<Size> {
        match kind {
            b"VP8 " => {
                let [flags, _, _, 0x9d, 0x01, 0x2a] = array(&mut data)? else {
                    return Err(FileBlocked);
                };
                if flags & 1 != 0 {
                    return Err(FileBlocked);
                }
                Ok((
                    u16::from_le_bytes(array(&mut data)?) as u32,
                    u16::from_le_bytes(array(&mut data)?) as u32,
                ))
            }
            b"VP8L" if array::<1>(&mut data)? == [0x2f] => {
                let bits = u32::from_le_bytes(array(&mut data)?);
                Ok(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
            }
            _ => Err(FileBlocked),
        }
    }

    if take(&mut bytes, 4)? != b"RIFF"
        || u32::from_le_bytes(array(&mut bytes)?) as usize != bytes.len()
        || take(&mut bytes, 4)? != b"WEBP"
    {
        return Err(FileBlocked);
    }
    let (kind, mut header) = chunk(&mut bytes)?;
    if kind != b"VP8X" {
        if !bytes.is_empty() {
            return Err(FileBlocked);
        }
        return pixels(bitstream(kind, header)?, 1);
    }
    let [flags, _, _, _] = array(&mut header)?;
    let animated = flags & 2 != 0;
    let size = dimensions(&mut header)?;
    pixels(size, 1)?;
    let mut frames = 0;
    while !bytes.is_empty() {
        let (kind, mut data) = chunk(&mut bytes)?;
        match kind {
            b"ANMF" if animated => {
                let offset = (2 * le24(&mut data)?, 2 * le24(&mut data)?);
                let rect = dimensions(&mut data)?;
                frame(size, offset, rect)?;
                take(&mut data, 4)?; // Frame duration and flags
                if data.starts_with(b"ALPH") {
                    chunk(&mut data)?;
                }
                let (kind, body) = chunk(&mut data)?;
                if bitstream(kind, body)? != rect || !data.is_empty() {
                    return Err(FileBlocked);
                }
                frames += 1;
            }
            b"VP8 " | b"VP8L" if !animated && frames == 0 && bitstream(kind, data)? == size => {
                frames = 1;
            }
            b"ICCP" | b"EXIF" | b"XMP " => (),
            b"ALPH" if !animated => (),
            b"ANIM" if animated => (),
            _ => return Err(FileBlocked),
        }
    }
    pixels(size, frames)
}
