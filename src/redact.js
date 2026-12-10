"use strict";

/**
 * One secret detector for every preview path.
 *
 * `sessions.js` and `session-sources/preview-util.js` each grew their own
 * `looksLikeSecret`, and the two disagreed: the sessions.js regex required
 * `sk-` followed by 12+ alphanumerics, so `sk-proj-…` / `sk-ant-api03-…`
 * slipped through, and it never matched `Bearer <jwt>`, `ghp_…`, `AKIA…` or
 * an EC private key. The same conversation was therefore redacted or leaked
 * depending on which parser happened to read it. Both now call this module.
 */

const REDACTED = "[redacted: possible secret content]";

/** Patterns that mark a whole preview message as secret-bearing. */
const SECRET_PATTERNS = [
  // OpenAI / Anthropic / generic "sk-" keys, including project and ant keys
  // (`sk-proj-…`, `sk-ant-api03-…`) whose hyphens the old class missed.
  /sk-[A-Za-z0-9_-]{12,}/,
  // Any `Bearer <token>` — covers JWTs and opaque access tokens.
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/i,
  // PEM private keys of every flavour (RSA, EC, OPENSSH, DSA, PKCS8…).
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  // GitHub personal / OAuth / app tokens.
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  // Provider-prefixed API keys and obvious assignments.
  /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*\S{8,}/i,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{30,}/,
  // Slack tokens.
  /\bxox[abprs]-[0-9A-Za-z-]{10,}/,
];

function looksLikeSecret(text) {
  if (!text || typeof text !== "string") return false;
  return SECRET_PATTERNS.some((re) => re.test(text));
}

module.exports = { REDACTED, SECRET_PATTERNS, looksLikeSecret };
