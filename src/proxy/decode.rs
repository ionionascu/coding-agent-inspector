//! Content encodings of relayed bodies. The relay passes a body on as it came; only the copy the
//! inspector keeps is decoded.

use std::io::Read;

/// `body` decoded by its Content-Encoding header (several are undone last first). A body cut off
/// in the middle gives what could be decoded of it. Errors: an encoding this does not know, a body
/// of which nothing could be decoded, or more than `limit` bytes.
pub fn decode(encoding: &str, body: Vec<u8>, limit: usize) -> Result<Vec<u8>, String> {
    let mut body = body;
    for e in encoding.rsplit(',').map(str::trim) {
        body = match e.to_ascii_lowercase().as_str() {
            "" | "identity" => body,
            "gzip" | "x-gzip" => read(flate2::read::MultiGzDecoder::new(&body[..]), limit)?,
            // Named after the zlib format; some servers send its bare contents.
            "deflate" => match read(flate2::read::ZlibDecoder::new(&body[..]), limit) {
                Err(e) if e == UNREADABLE => {
                    read(flate2::read::DeflateDecoder::new(&body[..]), limit)?
                }
                d => d?,
            },
            "br" => read(
                brotli_decompressor::Decompressor::new(&body[..], 4096),
                limit,
            )?,
            "zstd" => zstd(&body, limit)?,
            _ => return Err(format!("content encoding {e:?} is not known")),
        };
    }
    Ok(body)
}

const UNREADABLE: &str = "it could not be decoded";

fn read(mut r: impl Read, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match r.read(&mut buf) {
            Ok(0) => return Ok(out),
            Ok(n) => out.extend_from_slice(&buf[..n]),
            // It was cut off here: what came before counts.
            Err(_) if !out.is_empty() => return Ok(out),
            Err(_) => return Err(UNREADABLE.into()),
        }
        if out.len() > limit {
            return Err(format!("larger than {limit} bytes once decoded"));
        }
    }
}

fn zstd(mut body: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    // One frame after another, as a server that flushes each event may send.
    while !body.is_empty() {
        let before = body.len();
        let Ok(d) = ruzstd::decoding::StreamingDecoder::new(&mut body) else {
            if out.is_empty() {
                return Err(UNREADABLE.into());
            }
            break;
        };
        out.extend(read(d, limit - out.len().min(limit))?);
        if body.len() == before {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gz(b: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::GzEncoder::new(vec![], flate2::Compression::default());
        w.write_all(b).unwrap();
        w.finish().unwrap()
    }

    #[test]
    fn each_encoding_is_undone_the_last_applied_first() {
        let text = b"event: x\ndata: {}\n\n".repeat(50);
        let d = |e: &str, b: Vec<u8>| decode(e, b, 1 << 20).unwrap();
        assert_eq!(d("", text.clone()), text);
        assert_eq!(d("identity", text.clone()), text);
        assert_eq!(d("GZIP", gz(&text)), text);
        assert_eq!(d("gzip, gzip", gz(&gz(&text))), text);
        let mut z = flate2::write::ZlibEncoder::new(vec![], flate2::Compression::default());
        z.write_all(&text).unwrap();
        assert_eq!(d("deflate", z.finish().unwrap()), text);
        let mut z = flate2::write::DeflateEncoder::new(vec![], flate2::Compression::default());
        z.write_all(&text).unwrap();
        assert_eq!(d("deflate", z.finish().unwrap()), text);
        let level = ruzstd::encoding::CompressionLevel::Fastest;
        let z = ruzstd::encoding::compress_to_vec(&text[..], level);
        assert_eq!(d("zstd", [z.clone(), z].concat()), text.repeat(2));
        // "hello\n", as the brotli tool writes it uncompressed.
        let br = [0x8f, 0x02, 0x80, b'h', b'e', b'l', b'l', b'o', b'\n', 0x03];
        assert_eq!(d("br", br.to_vec()), b"hello\n");
    }

    #[test]
    fn what_follows_the_last_frame_is_left_out() {
        let mut z = ruzstd::encoding::compress_to_vec(
            &b"one"[..],
            ruzstd::encoding::CompressionLevel::Fastest,
        );
        z.extend(b"no frame");
        assert_eq!(decode("zstd", z, 100).unwrap(), b"one");
    }

    #[test]
    fn a_body_cut_off_gives_what_arrived() {
        let text: Vec<u8> = (0..60_000u32).flat_map(|n| n.to_le_bytes()).collect();
        let mut whole = gz(&text);
        whole.truncate(whole.len() / 2);
        let got = decode("gzip", whole, 1 << 20).unwrap();
        assert!(!got.is_empty() && got.len() < text.len());
        assert_eq!(got, text[..got.len()]);
    }

    #[test]
    fn a_body_of_which_nothing_can_be_decoded_is_not_passed_off_as_empty() {
        for e in ["gzip", "deflate", "br", "zstd"] {
            let got = decode(e, b"\xff\xffnonsense, not compressed".to_vec(), 999);
            assert_eq!(got.unwrap_err(), UNREADABLE, "{e}");
            assert_eq!(
                decode("gzip", gz(b""), 9).unwrap(),
                b"",
                "one that is empty"
            );
        }
    }

    #[test]
    fn an_unknown_encoding_or_a_body_too_large_is_refused() {
        assert!(decode("lzma", vec![1], 9).unwrap_err().contains("lzma"));
        let bomb = gz(&vec![0; 100_000]);
        assert!(decode("gzip", bomb, 99_999).unwrap_err().contains("larger"));
    }
}
