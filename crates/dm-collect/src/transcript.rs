use std::fs::{File, Metadata};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use zstd::stream::read::Decoder;

use super::ParserState;

const SAMPLE_SIZE: usize = 1024;
const MAX_LINE: usize = 16 * 1024 * 1024;

// Consume an oversized line through its delimiter without parsing a suffix as a new event.
pub(super) fn read_log_line(reader: &mut dyn BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let len = reader.take(MAX_LINE as u64 + 1).read_until(b'\n', line)?;
    if len > MAX_LINE {
        if !line.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
        }
        line.clear();
    }
    Ok(len != 0)
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Cursor {
    offset: u64,
    #[serde(default)]
    discard_tail: bool,
    file: FileIdentity,
    fingerprint: u64,
    pub state: ParserState,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct FileIdentity {
    created: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl FileIdentity {
    fn of(metadata: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        Self {
            created: metadata.created().ok(),
            #[cfg(unix)]
            device: metadata.dev(),
            #[cfg(unix)]
            inode: metadata.ino(),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Format {
    Jsonl,
    ZstdFrames,
    ZstdSnapshot,
    JsonSnapshot,
}

impl Format {
    pub(super) const fn code(self) -> u8 {
        match self {
            Self::Jsonl => 0,
            Self::ZstdFrames => 1,
            Self::ZstdSnapshot => 2,
            Self::JsonSnapshot => 3,
        }
    }
}

pub(super) struct Log {
    file: File,
    identity: FileIdentity,
    size: u64,
    format: Format,
}

impl Log {
    pub fn open(path: &Path, format: Format) -> io::Result<Self> {
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        Ok(Self {
            file,
            identity: FileIdentity::of(&metadata),
            size: metadata.len(),
            format,
        })
    }

    pub fn can_resume(&mut self, cursor: &Cursor, previous_size: u64) -> io::Result<bool> {
        Ok(matches!(self.format, Format::Jsonl | Format::ZstdFrames)
            && self.size > previous_size
            && cursor.offset <= previous_size
            && self.identity == cursor.file
            && fingerprint(&mut self.file, cursor.offset)? == cursor.fingerprint)
    }

    pub fn matches_unchanged(&mut self, cursor: &Cursor, previous_size: u64) -> io::Result<bool> {
        Ok(matches!(self.format, Format::Jsonl | Format::ZstdFrames)
            && self.size == previous_size
            && cursor.offset == previous_size
            && self.identity == cursor.file
            && fingerprint(&mut self.file, cursor.offset)? == cursor.fingerprint)
    }

    pub fn parse(
        mut self,
        checkpoint: Option<Cursor>,
        mut parse: impl FnMut(&mut dyn BufRead, &mut ParserState) -> anyhow::Result<()>,
    ) -> anyhow::Result<Option<Cursor>> {
        let (start, mut state, mut discard_tail) = checkpoint.map_or_else(
            || (0, ParserState::default(), false),
            |checkpoint| (checkpoint.offset, checkpoint.state, checkpoint.discard_tail),
        );
        let end = match self.format {
            Format::Jsonl => {
                let complete = complete_lines(&mut self.file, start, self.size)?;
                self.file.seek(SeekFrom::Start(start))?;
                let mut reader = BufReader::new((&mut self.file).take(complete - start));
                if discard_tail {
                    reader.skip_until(b'\n')?;
                }
                parse(&mut reader, &mut state)?;
                discard_tail =
                    (discard_tail && complete == start) || self.size - complete > MAX_LINE as u64;
                if discard_tail { self.size } else { complete }
            }
            Format::ZstdFrames => {
                self.file.seek(SeekFrom::Start(start))?;
                let file = BufReader::new(&mut self.file);
                parse_frames(
                    file.take(self.size - start),
                    start,
                    &mut discard_tail,
                    |reader| parse(reader, &mut state),
                )?
            }
            Format::ZstdSnapshot => {
                let mut reader = BufReader::new(Decoder::new(self.file.take(self.size))?);
                parse(&mut reader, &mut state)?;
                return Ok(None);
            }
            Format::JsonSnapshot => {
                parse(&mut BufReader::new(self.file.take(self.size)), &mut state)?;
                return Ok(None);
            }
        };
        let fingerprint = fingerprint(&mut self.file, end)?;
        Ok(Some(Cursor {
            offset: end,
            discard_tail,
            file: self.identity,
            fingerprint,
            state,
        }))
    }
}

// A same-size edit, shrink or changed anchor triggers a full replay. For an
// append, sample the beginning, middle and the bytes just before the cursor.
// These bounded checks are not a full integrity check for arbitrary rewrites.
fn fingerprint(file: &mut File, end: u64) -> io::Result<u64> {
    let mut buffer = [0; SAMPLE_SIZE];
    let sample = SAMPLE_SIZE as u64;
    let last = end.saturating_sub(sample);
    let mut hasher = DefaultHasher::new();
    for (start, stop) in [
        (0, end.min(sample)),
        (last / 2, (last / 2 + sample).min(end)),
        (last, end),
    ] {
        if start == stop {
            continue;
        }
        let length = usize::try_from(stop - start).expect("at most one sample");
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut buffer[..length])?;
        hasher.write(&buffer[..length]);
        if stop == end && start == 0 {
            break;
        }
    }
    Ok(hasher.finish())
}

// Only scan backwards through new bytes. A valid JSON value without its
// newline may still be modified by the writer, so it is not committed yet.
fn complete_lines(file: &mut File, start: u64, mut end: u64) -> io::Result<u64> {
    let mut buffer = [0; 8192];
    while end > start {
        let from = end.saturating_sub(buffer.len() as u64).max(start);
        let length = usize::try_from(end - from).expect("bounded block");
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(&mut buffer[..length])?;
        if let Some(last) = buffer[..length].iter().rposition(|byte| *byte == b'\n') {
            return Ok(from + last as u64 + 1);
        }
        end = from;
    }
    Ok(start)
}

fn parse_frames(
    mut reader: io::Take<impl BufRead + Seek>,
    start: u64,
    discard_tail: &mut bool,
    mut parse: impl FnMut(&mut dyn BufRead) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let length = reader.limit();
    let mut decoded = Vec::new();
    let mut committed = start;
    let mut tail = if *discard_tail { MAX_LINE + 1 } else { 0 };
    let mut replay = false;
    'frames: while !reader.fill_buf()?.is_empty() {
        let mut frame = BufReader::new(Decoder::with_buffer(&mut reader)?.single_frame());
        loop {
            let chunk = match frame.fill_buf() {
                Ok([]) => break,
                Ok(chunk) => chunk,
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break 'frames,
                Err(error) => return Err(error.into()),
            };
            let len = chunk.len();
            tail = chunk
                .iter()
                .rposition(|&b| b == b'\n')
                .map_or_else(|| tail.saturating_add(len), |last| len - last - 1);
            replay |= decoded.len() + len > MAX_LINE;
            if !replay {
                decoded.extend_from_slice(chunk);
            }
            frame.consume(len);
        }
        // A logical line may span frames. Commit only at a line boundary or
        // after a known oversized tail whose continuation will be discarded.
        if (1..=MAX_LINE).contains(&tail) {
            continue;
        }
        let end = start + (length - reader.limit());
        let mut consume = |input: &mut dyn BufRead| -> anyhow::Result<()> {
            if *discard_tail {
                input.skip_until(b'\n')?;
            }
            parse(input)
        };
        if replay {
            // Replay large complete frame groups as a stream, retaining valid short lines.
            let file = reader.get_mut();
            file.seek(SeekFrom::Start(committed))?;
            consume(&mut BufReader::new(Decoder::new(
                file.take(end - committed),
            )?))?;
            file.seek(SeekFrom::Start(end))?;
        } else if !decoded.is_empty() {
            consume(&mut decoded.as_slice())?;
        }
        *discard_tail = tail > MAX_LINE;
        committed = end;
        decoded.clear();
        replay = false;
    }
    Ok(committed)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    use anyhow::Result;

    use super::*;

    #[test]
    fn jsonl_resume_after_restart_reads_only_complete_new_lines() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("active.jsonl");
        let prefix = b"{\"historical\":true}\n".repeat(50_000);
        let partial = b"{\"new\":true}";
        let mut file = File::create(&path)?;
        file.write_all(&prefix)?;
        file.write_all(partial)?;
        let previous_size = file.metadata()?.len();
        drop(file);

        let cursor = Log::open(&path, Format::Jsonl)?
            .parse(None, |reader, _| {
                let mut seen = Vec::new();
                reader.read_to_end(&mut seen)?;
                assert_eq!(seen, prefix);
                Ok(())
            })?
            .expect("plain-log cursor");
        assert_eq!(cursor.offset, prefix.len() as u64);
        let cursor = serde_json::from_slice(&serde_json::to_vec(&cursor)?)?;
        OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"\n{\"another\":true}\n")?;

        let mut log = Log::open(&path, Format::Jsonl)?;
        assert!(log.can_resume(&cursor, previous_size)?);
        let mut seen = String::new();
        log.parse(Some(cursor), |reader, _| {
            reader.read_to_string(&mut seen)?;
            Ok(())
        })?;
        assert_eq!(seen, "{\"new\":true}\n{\"another\":true}\n");
        Ok(())
    }

    #[test]
    fn skips_oversized_lines_across_appends_without_losing_valid_neighbors() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("large");
        let mut first = b"before\n".to_vec();
        first.resize(MAX_LINE + 32, b'x');
        for format in [Format::Jsonl, Format::ZstdFrames] {
            let encode = |bytes: &[u8]| match format {
                Format::ZstdFrames => zstd::stream::encode_all(bytes, 1),
                _ => Ok(bytes.to_vec()),
            };
            let mut seen = Vec::new();
            let mut collect = |reader: &mut dyn BufRead, _: &mut ParserState| -> Result<()> {
                let mut line = Vec::new();
                while read_log_line(reader, &mut line)? {
                    seen.extend_from_slice(&line);
                }
                Ok(())
            };
            fs::write(&path, encode(&first)?)?;
            let cursor = Log::open(&path, format)?
                .parse(None, &mut collect)?
                .expect("incremental cursor");
            assert_eq!(cursor.offset, path.metadata()?.len());
            OpenOptions::new()
                .append(true)
                .open(&path)?
                .write_all(&encode(b"ignored suffix\nafter\n")?)?;
            Log::open(&path, format)?.parse(Some(cursor), collect)?;
            assert_eq!(seen, b"before\nafter\n");
        }
        Ok(())
    }

    #[test]
    fn growth_after_a_rewrite_is_not_an_append() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("rewritten.jsonl");
        let initial = b"{\"workspace\":\"/first\"}\n";
        fs::write(&path, initial)?;
        let cursor = Log::open(&path, Format::Jsonl)?
            .parse(None, |_, _| Ok(()))?
            .expect("plain-log cursor");

        // The replacement stays at the same path and is larger than before.
        fs::write(&path, b"{\"workspace\":\"/other\"}\n{\"new\":true}\n")?;
        let mut rewritten = Log::open(&path, Format::Jsonl)?;
        assert!(!rewritten.can_resume(&cursor, initial.len() as u64)?);
        Ok(())
    }
}
