//! Compact binary envelope with adaptive zstd compression for per-file checkpoints.

use std::io::Cursor;

use anyhow::{Result, bail};
use serde::Serialize;
use serde::de::DeserializeOwned;

const MAGIC_RAW: &[u8] = b"DMC0";
const MAGIC_ZSTD: &[u8] = b"DMC1";
const COMPRESS_THRESHOLD: usize = 160;

pub(super) fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    let raw = serde_json::to_vec(value)?;
    if raw.len() >= COMPRESS_THRESHOLD {
        let compressed = zstd::stream::encode_all(Cursor::new(&raw), 1)?;
        if compressed.len() < raw.len() {
            let mut out = Vec::with_capacity(MAGIC_ZSTD.len() + compressed.len());
            out.extend_from_slice(MAGIC_ZSTD);
            out.extend_from_slice(&compressed);
            return Ok(out);
        }
    }
    let mut out = Vec::with_capacity(MAGIC_RAW.len() + raw.len());
    out.extend_from_slice(MAGIC_RAW);
    out.extend_from_slice(&raw);
    Ok(out)
}

pub(super) fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    if bytes.len() < 4 {
        bail!("truncated checkpoint payload");
    }
    let (magic, payload) = bytes.split_at(4);
    match magic {
        MAGIC_RAW => Ok(serde_json::from_slice(payload)?),
        MAGIC_ZSTD => {
            let decoded = zstd::stream::decode_all(Cursor::new(payload))?;
            Ok(serde_json::from_slice(&decoded)?)
        }
        _ => bail!("unsupported checkpoint codec version"),
    }
}
