use std::num::NonZeroU32;
use std::sync::Mutex;

use anyhow::{Result, anyhow};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{aead, digest, hmac, pbkdf2, rand};

const N: usize = 1 << 14;
const R: usize = 8;
const WORDS: usize = 32 * R;
const SALT: &[u8] = b"doramonitor-ws-crypt-v1";
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

type Key = [u8; 32];
type Block = [u32; WORDS];

static KEYS: Mutex<Vec<(Key, Key)>> = Mutex::new(Vec::new());

pub(super) fn derive_key(secret: &str) -> Option<aead::LessSafeKey> {
    // Include U+FEFF, which JavaScript's String.trim removes.
    let secret =
        secret.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if secret.is_empty() {
        return None;
    }
    let hash = digest::digest(&digest::SHA256, secret.as_bytes());
    let mut keys = KEYS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let key = if let Some((_, key)) = keys.iter().find(|(id, _)| id.as_slice() == hash.as_ref()) {
        *key
    } else {
        let key = scrypt(secret.as_bytes());
        if keys.len() == 8 {
            keys.clear();
        }
        let mut id = [0; 32];
        id.copy_from_slice(hash.as_ref());
        keys.push((id, key));
        key
    };
    aead::UnboundKey::new(&aead::AES_256_GCM, &key)
        .ok()
        .map(aead::LessSafeKey::new)
}

// RFC 7914 with the legacy channel's fixed N, r, p=1, and 32-byte output.
fn scrypt(password: &[u8]) -> Key {
    let mut bytes = [0; WORDS * 4];
    let prf = pbkdf2::PBKDF2_HMAC_SHA256;
    pbkdf2::derive(prf, NonZeroU32::MIN, SALT, password, &mut bytes);
    let mut block = [0; WORDS];
    for (word, bytes) in block.iter_mut().zip(bytes.chunks_exact(4)) {
        *word = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    }
    let mut memory = Vec::with_capacity(N);
    for _ in 0..N {
        memory.push(block);
        block_mix(&mut block);
    }
    for _ in 0..N {
        // Integerify takes the last 64-byte chunk as LE. N divides 2^32.
        let index = (block[WORDS - 16] as usize) & (N - 1);
        for (word, mix) in block.iter_mut().zip(&memory[index]) {
            *word ^= mix;
        }
        block_mix(&mut block);
    }
    for (word, bytes) in block.into_iter().zip(bytes.chunks_exact_mut(4)) {
        bytes.copy_from_slice(&word.to_le_bytes());
    }
    let mut key = [0; 32];
    pbkdf2::derive(prf, NonZeroU32::MIN, &bytes, password, &mut key);
    key
}

fn block_mix(block: &mut Block) {
    let mut mixed = [0; WORDS];
    let mut x = [0; 16];
    x.copy_from_slice(&block[WORDS - 16..]);
    for (i, chunk) in block.chunks_exact(16).enumerate() {
        for (word, input) in x.iter_mut().zip(chunk) {
            *word ^= input;
        }
        salsa20_8(&mut x);
        let start = (i / 2 + (i % 2) * R) * 16;
        mixed[start..start + 16].copy_from_slice(&x);
    }
    *block = mixed;
}

fn salsa20_8(block: &mut [u32; 16]) {
    #[inline]
    fn mix(words: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
        words[b] ^= words[a].wrapping_add(words[d]).rotate_left(7);
        words[c] ^= words[b].wrapping_add(words[a]).rotate_left(9);
        words[d] ^= words[c].wrapping_add(words[b]).rotate_left(13);
        words[a] ^= words[d].wrapping_add(words[c]).rotate_left(18);
    }

    let mut x = *block;
    for _ in 0..4 {
        mix(&mut x, 0, 4, 8, 12);
        mix(&mut x, 5, 9, 13, 1);
        mix(&mut x, 10, 14, 2, 6);
        mix(&mut x, 15, 3, 7, 11);
        mix(&mut x, 0, 1, 2, 3);
        mix(&mut x, 5, 6, 7, 4);
        mix(&mut x, 10, 11, 8, 9);
        mix(&mut x, 15, 12, 13, 14);
    }
    for (word, output) in block.iter_mut().zip(x) {
        *word = word.wrapping_add(output);
    }
}

pub(super) fn encrypt(key: &aead::LessSafeKey, text: &str) -> Result<String> {
    let mut nonce = [0; NONCE_LEN];
    rand::SecureRandom::fill(&rand::SystemRandom::new(), &mut nonce)
        .map_err(|_| anyhow!("could not generate a workspace encryption nonce"))?;
    let mut payload = Vec::with_capacity(NONCE_LEN + TAG_LEN + text.len());
    payload.extend_from_slice(&nonce);
    payload.resize(NONCE_LEN + TAG_LEN, 0);
    payload.extend_from_slice(text.as_bytes());
    let tag = key
        .seal_in_place_separate_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut payload[NONCE_LEN + TAG_LEN..],
        )
        .map_err(|_| anyhow!("could not encrypt workspace identity"))?;
    payload[NONCE_LEN..NONCE_LEN + TAG_LEN].copy_from_slice(tag.as_ref());
    let mut encoded = String::from("v1.");
    URL_SAFE_NO_PAD.encode_string(payload, &mut encoded);
    Ok(encoded)
}

pub(super) fn decrypt(key: &aead::LessSafeKey, payload: &str) -> Option<String> {
    let mut payload = URL_SAFE_NO_PAD.decode(payload.strip_prefix("v1.")?).ok()?;
    if payload.len() <= NONCE_LEN + TAG_LEN {
        return None;
    }
    let nonce = aead::Nonce::try_assume_unique_for_key(&payload[..NONCE_LEN]).ok()?;
    // Node stores the tag first; ring authenticates it after the ciphertext.
    let data = &mut payload[NONCE_LEN..];
    data.rotate_left(TAG_LEN);
    let len = key
        .open_in_place(nonce, aead::Aad::empty(), data)
        .ok()?
        .len();
    payload.copy_within(NONCE_LEN..NONCE_LEN + len, 0);
    payload.truncate(len);
    String::from_utf8(payload).ok()
}

pub(super) fn slot(hmac_key: &hmac::Key, workspace: &str) -> String {
    let tag = hmac::sign(hmac_key, workspace.as_bytes());
    hex::encode(&tag.as_ref()[..8])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_workspace_vectors() -> Result<()> {
        let key =
            derive_key("  correct horse battery staple\u{feff}").ok_or_else(|| anyhow!("key"))?;
        let text = r"D:\资料\工作区";
        let node = "v1.ABEiM0RVZneImaq77E3LHuVVQjfWssGPkKR_aeZXrwa_TzOVbZTkU4uBcTHQvw8";
        assert_eq!(decrypt(&key, node).as_deref(), Some(text));
        let another = derive_key("测试 密码 🔐").ok_or_else(|| anyhow!("Unicode key"))?;
        let unicode = "v1.ABEiM0RVZneImaq7YukdxxfVqtJxcuj-myWW6UzHvPNT_sTsBe5Kr6JeAWJ05fw";
        assert_eq!(decrypt(&another, unicode).as_deref(), Some(text));
        assert!(decrypt(&another, node).is_none());
        let encrypted = encrypt(&key, text)?;
        assert_eq!(decrypt(&key, &encrypted).as_deref(), Some(text));
        assert_ne!(encrypted, encrypt(&key, text)?);
        assert_eq!(
            slot(&hmac::Key::new(hmac::HMAC_SHA256, &[b'c'; 32]), text),
            "81f4993a537a1fb1"
        );
        Ok(())
    }
}
