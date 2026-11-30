"use strict";

/**
 * Workspace identity encryption for the sync channel (SSH/WebDAV/local share).
 *
 * Workspace keys are real file paths — sensitive. Across the sync channel they
 * used to travel only as salted HMAC slots (unmergeable, display-unfriendly).
 * When the user configures the SAME `sync.workspaceSecret` on both devices,
 * the sender encrypts the real key + display name with AES-256-GCM and the
 * receiver decrypts them locally; the HMAC slot remains on the wire purely as
 * a stable, non-reversible join id.
 *
 * Efficiency: AES-256-GCM is hardware-accelerated (AES-NI); the secret is
 * stretched once via scrypt (N=16384) and cached per process. Payloads are
 * `v1.` + base64url(iv | tag | ciphertext).
 */

const crypto = require("crypto");

const SCRYPT_SALT = "doramonitor-ws-crypt-v1";
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const keyCache = new Map(); // secret -> Buffer(32), bounded

/** Derive (and cache) the AES-256 key for a configured secret. null if unset. */
function deriveKey(secret) {
  const s = String(secret || "").trim();
  if (!s) return null;
  let key = keyCache.get(s);
  if (!key) {
    if (keyCache.size >= 8) keyCache.clear();
    key = crypto.scryptSync(s, SCRYPT_SALT, 32, SCRYPT_OPTS);
    keyCache.set(s, key);
  }
  return key;
}

/** Encrypt utf8 text -> "v1.<base64url>", or null on failure. */
function encryptText(key, text) {
  if (!key) return null;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
    return "v1." + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64url");
  } catch {
    return null;
  }
}

/** Decrypt a "v1." payload -> utf8 text; null when key is missing/payload invalid. */
function decryptText(key, payload) {
  if (!key || typeof payload !== "string" || !payload.startsWith("v1.")) return null;
  try {
    const raw = Buffer.from(payload.slice(3), "base64url");
    if (raw.length <= 28) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

module.exports = { deriveKey, encryptText, decryptText };
