//! Reads the messages of a relayed WebSocket from a copy of its bytes. The relay passes the bytes
//! on as they come, so frames, their masks and their compression reach the other side unchanged;
//! nothing here can hold them up or alter them.

use flate2::{Decompress, FlushDecompress, Status};

/// How a side's messages are compressed, as the server's answer to the upgrade says
/// (permessage-deflate, RFC 7692).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Deflate {
    pub on: bool,
    /// Whether each message is compressed on its own.
    pub client_alone: bool,
    pub server_alone: bool,
}

impl Deflate {
    /// From the `Sec-WebSocket-Extensions` header of the upstream's answer.
    pub fn negotiated(header: &str) -> Deflate {
        let mut d = Deflate::default();
        for p in header.split([';', ',']).map(str::trim) {
            match p {
                "permessage-deflate" => d.on = true,
                "client_no_context_takeover" => d.client_alone = true,
                "server_no_context_takeover" => d.server_alone = true,
                _ => {}
            }
        }
        d
    }
}

/// One direction of a connection.
pub struct Reader {
    buf: Vec<u8>,
    message: Vec<u8>,
    compressed: bool,
    inflate: Option<Decompress>,
    alone: bool,
    /// The largest message read. One past it ends the reading: what follows can depend on it.
    limit: usize,
    lost: bool,
}

#[derive(Debug, PartialEq)]
pub enum Message {
    Text(String),
    /// This side said it closes the connection.
    Close,
}

impl Reader {
    pub fn new(deflate: bool, alone: bool, limit: usize) -> Reader {
        Reader {
            buf: vec![],
            message: vec![],
            compressed: false,
            inflate: deflate.then(|| Decompress::new(false)),
            alone,
            limit,
            lost: false,
        }
    }

    /// Whether the reading stopped: the bytes were no frames, or a message was too large.
    pub fn lost(&self) -> bool {
        self.lost
    }

    /// The messages that `bytes` complete.
    pub fn read(&mut self, bytes: &[u8]) -> Vec<Message> {
        let mut out = vec![];
        if self.lost {
            return out;
        }
        self.buf.extend_from_slice(bytes);
        let mut at = 0;
        while let Some((head, len)) = self.frame(at) {
            let (first, mask) = (self.buf[at], self.buf[at + 1] & 0x80 != 0);
            let (from, to) = (at + head, at + head + len);
            let mut data = self.buf[from..to].to_vec();
            if mask {
                let key: [u8; 4] = self.buf[from - 4..from].try_into().expect("four bytes");
                data.iter_mut()
                    .zip(key.iter().cycle())
                    .for_each(|(b, k)| *b ^= k);
            }
            at = to;
            // An extension that nobody agreed on: what its frames hold is not known.
            let agreed = if self.inflate.is_some() { 0x40 } else { 0 };
            if first & 0x70 & !agreed != 0 {
                self.lost = true;
                break;
            }
            match first & 0x0f {
                op @ 0..=2 => {
                    if op != 0 {
                        self.message.clear();
                        self.compressed = first & 0x40 != 0;
                    }
                    self.message.extend(data);
                    if self.message.len() > self.limit {
                        self.lost = true;
                    } else if first & 0x80 != 0 {
                        out.extend(self.finish());
                    }
                }
                8 => out.push(Message::Close),
                // Pings and pongs.
                9 | 10 => {}
                _ => self.lost = true,
            }
            if self.lost {
                break;
            }
        }
        self.buf.drain(..at);
        out
    }

    /// The size of the head and of the data of the frame at `at`, once it is all there.
    fn frame(&mut self, at: usize) -> Option<(usize, usize)> {
        let b = &self.buf[at..];
        let mask = if *b.get(1)? & 0x80 != 0 { 4 } else { 0 };
        let (head, len) = match b[1] & 0x7f {
            126 => (4, u16::from_be_bytes(b.get(2..4)?.try_into().ok()?) as u64),
            127 => (10, u64::from_be_bytes(b.get(2..10)?.try_into().ok()?)),
            n => (2, n as u64),
        };
        if len > self.limit as u64 {
            self.lost = true;
            return None;
        }
        let (head, len) = (head + mask, len as usize);
        (b.len() >= head + len).then_some((head, len))
    }

    fn finish(&mut self) -> Option<Message> {
        let data = std::mem::take(&mut self.message);
        let text = if self.compressed {
            self.inflated(data)?
        } else {
            data
        };
        Some(Message::Text(String::from_utf8_lossy(&text).into_owned()))
    }

    fn inflated(&mut self, mut data: Vec<u8>) -> Option<Vec<u8>> {
        // The sender leaves out the four bytes that end each message.
        data.extend([0, 0, 0xff, 0xff]);
        let (limit, alone) = (self.limit, self.alone);
        let z = self.inflate.as_mut()?;
        let mut out = Vec::with_capacity(data.len() * 4);
        let from = z.total_in();
        loop {
            let used = (z.total_in() - from) as usize;
            if out.capacity() - out.len() < 1024 {
                out.reserve(out.capacity().max(4096));
            }
            let had = out.len();
            match z.decompress_vec(&data[used..], &mut out, FlushDecompress::Sync) {
                Ok(Status::Ok | Status::BufError) if out.len() <= limit => {
                    // Over once a call takes nothing and gives nothing: it may hold output back
                    // after it took all of the input.
                    if out.len() == had && (z.total_in() - from) as usize == used {
                        break;
                    }
                }
                Ok(Status::StreamEnd) => break,
                _ => {
                    self.lost = true;
                    return None;
                }
            }
        }
        if alone {
            z.reset(false);
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};

    fn frame(first: u8, data: &[u8], mask: bool) -> Vec<u8> {
        let mut f = vec![first];
        let m = if mask { 0x80 } else { 0 };
        match data.len() {
            n if n < 126 => f.push(m | n as u8),
            n if n < 65536 => {
                f.push(m | 126);
                f.extend((n as u16).to_be_bytes());
            }
            n => {
                f.push(m | 127);
                f.extend((n as u64).to_be_bytes());
            }
        }
        let key = [7, 1, 9, 200];
        if mask {
            f.extend(key);
            f.extend(data.iter().zip(key.iter().cycle()).map(|(b, k)| b ^ k));
        } else {
            f.extend(data);
        }
        f
    }

    fn texts(m: Vec<Message>) -> Vec<String> {
        m.into_iter()
            .filter_map(|m| match m {
                Message::Text(t) => Some(t),
                Message::Close => None,
            })
            .collect()
    }

    #[test]
    fn messages_are_read_whatever_pieces_their_bytes_come_in() {
        let long = "x".repeat(200);
        let huge = "y".repeat(70_000);
        let bytes = [
            frame(0x81, b"one", true),
            frame(0x89, b"ping", true),
            // In two frames, with a ping between them.
            frame(0x01, b"tw", true),
            frame(0x8a, b"", true),
            frame(0x80, b"o", true),
            frame(0x81, long.as_bytes(), false),
            frame(0x81, huge.as_bytes(), true),
            frame(0x88, b"\x03\xe8", true),
        ]
        .concat();
        for size in [1, 3, 1000, bytes.len()] {
            let mut r = Reader::new(false, false, 1 << 20);
            let all: Vec<Message> = bytes.chunks(size).flat_map(|c| r.read(c)).collect();
            assert_eq!(all.last(), Some(&Message::Close));
            assert_eq!(texts(all), ["one", "two", &long, &huge]);
            assert!(!r.lost());
        }
    }

    #[test]
    fn compressed_messages_are_read_with_and_without_what_came_before() {
        for alone in [false, true] {
            let mut z = Compress::new(Compression::default(), false);
            let mut r = Reader::new(true, alone, 1 << 20);
            for text in [
                "{\"a\": \"hello hello\"}",
                "{\"a\": \"hello hello\"}",
                &"ab".repeat(50_000),
            ] {
                let mut c = Vec::with_capacity(200_000);
                z.compress_vec(text.as_bytes(), &mut c, FlushCompress::Sync)
                    .unwrap();
                assert_eq!(c.split_off(c.len() - 4), [0, 0, 0xff, 0xff]);
                if alone {
                    z.reset();
                }
                assert_eq!(texts(r.read(&frame(0xc1, &c, true))), [text]);
            }
            // A message sent uncompressed all the same.
            assert_eq!(texts(r.read(&frame(0x81, b"plain", true))), ["plain"]);
        }
    }

    #[test]
    fn a_message_whose_compression_was_finished_is_read() {
        let mut z = Compress::new(Compression::default(), false);
        let mut c = Vec::with_capacity(100);
        z.compress_vec(b"the end", &mut c, FlushCompress::Finish)
            .unwrap();
        let mut r = Reader::new(true, true, 1000);
        for _ in 0..2 {
            assert_eq!(texts(r.read(&frame(0xc1, &c, true))), ["the end"]);
        }
    }

    #[test]
    fn what_can_t_be_read_stops_the_reading_and_nothing_else() {
        let mut r = Reader::new(false, false, 10);
        assert!(r.read(&frame(0x81, &[b'x'; 11], true)).is_empty() && r.lost());
        assert!(r.read(&frame(0x81, b"later", true)).is_empty());
        let mut r = Reader::new(false, false, 10);
        r.read(&frame(0x01, b"123456", true));
        assert!(r.read(&frame(0x80, b"123456", true)).is_empty() && r.lost());
        let mut r = Reader::new(false, false, 10);
        assert!(r.read(&frame(0x83, b"", true)).is_empty() && r.lost());
        // Compressed, though the server never agreed to it.
        let mut r = Reader::new(false, false, 10);
        assert!(r.read(&frame(0xc1, b"abc", true)).is_empty() && r.lost());
        let mut r = Reader::new(true, false, 10);
        assert!(r.read(&frame(0xa1, b"abc", true)).is_empty() && r.lost());
        // One that expands past the limit.
        let mut z = Compress::new(Compression::default(), false);
        let mut c = Vec::with_capacity(1000);
        z.compress_vec(&[b'x'; 5000], &mut c, FlushCompress::Sync)
            .unwrap();
        c.truncate(c.len() - 4);
        let mut r = Reader::new(true, false, 1000);
        assert!(r.read(&frame(0xc1, &c, true)).is_empty() && r.lost());
    }

    #[test]
    fn the_answer_to_the_upgrade_says_how_messages_are_compressed() {
        assert_eq!(Deflate::negotiated(""), Deflate::default());
        let d = Deflate::negotiated(
            "permessage-deflate; server_no_context_takeover; client_max_window_bits=15",
        );
        assert_eq!((d.on, d.client_alone, d.server_alone), (true, false, true));
        assert!(Deflate::negotiated("permessage-deflate;client_no_context_takeover").client_alone);
    }
}
