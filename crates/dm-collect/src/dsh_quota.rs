//! Read-only access to the `DeepSeek` API key that dsh stores.
//!
//! dsh keeps its credentials in a YAML file whose layout is not documented. Only
//! the two lines this build needs are recognised: the start of the `refs` block
//! and, inside it, the `DEEPSEEK_API_KEY` entry. Everything else is left unread.
//!
//! The key is a secret. It is returned only to the code that sends it to
//! `DeepSeek`, and this module never formats or logs it.

use std::path::Path;

use anyhow::Result;

/// The name of the credentials file below a dsh source root.
const CREDENTIALS_FILE: &str = ".credentials.yaml";
/// The entry dsh stores the `DeepSeek` API key under.
const ENTRY: &str = "DEEPSEEK_API_KEY";

/// The API key dsh uses for `DeepSeek`, when it has stored one.
///
/// # Errors
///
/// Returns an error when the credentials file exists but cannot be read.
pub fn deepseek_api_key(dsh_dir: &Path) -> Result<Option<String>> {
    let path = dsh_dir.join(CREDENTIALS_FILE);
    if !path.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(path)?;
    Ok(api_key_in(&text))
}

/// Remove trailing YAML comments (outside quotes) and outer quotes from a scalar.
fn clean_scalar(value: &str) -> &str {
    let trimmed = value.trim();
    for quote in ['"', '\''] {
        if let Some(rest) = trimmed.strip_prefix(quote)
            && let Some(end) = rest.find(quote)
        {
            return rest.get(..end).unwrap_or(rest);
        }
    }
    let without_comment = trimmed
        .find('#')
        .filter(|&idx| idx == 0 || trimmed.as_bytes()[idx - 1].is_ascii_whitespace())
        .map_or(trimmed, |idx| trimmed.get(..idx).unwrap_or(trimmed));
    without_comment.trim()
}

fn api_key_in(text: &str) -> Option<String> {
    let mut in_refs = false;
    for line in text.lines() {
        let body = line.trim_start();
        let top_level = body.len() == line.len();
        if body == "refs:" {
            in_refs = top_level;
            continue;
        }
        // The next top-level entry ends the `refs` block.
        if in_refs && top_level && !body.is_empty() && !body.starts_with('#') {
            return None;
        }
        if !in_refs || top_level {
            continue;
        }
        if let Some(value) = body.strip_prefix(ENTRY) {
            let Some(value) = value.strip_prefix(':').map(str::trim) else {
                continue;
            };
            let key = clean_scalar(value);
            if !key.is_empty() {
                return Some(key.to_owned());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_deepseek_key_inside_the_refs_block() {
        let text = "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    token: not-a-key\nrefs:\n  KIMI_CODING_API_KEY: kimi-secret\n  DEEPSEEK_API_KEY: sk-deepseek\n  BAILIAN_API_KEY: other\n";
        assert_eq!(api_key_in(text).as_deref(), Some("sk-deepseek"));
    }

    #[test]
    fn quoted_values_lose_their_quotes() {
        for (line, expected) in [
            ("  DEEPSEEK_API_KEY: \"sk-quoted\"\n", "sk-quoted"),
            (
                "  DEEPSEEK_API_KEY: \"sk-commented\" # trailing note\n",
                "sk-commented",
            ),
            (
                "  DEEPSEEK_API_KEY: sk-inline-note # trailing note\n",
                "sk-inline-note",
            ),
            ("  DEEPSEEK_API_KEY: 'sk-single'\n", "sk-single"),
            ("  DEEPSEEK_API_KEY:  sk-spaced  \n", "sk-spaced"),
            ("  DEEPSEEK_API_KEY: \"\"\n", ""),
        ] {
            let text = format!("refs:\n{line}");
            assert_eq!(
                api_key_in(&text).as_deref(),
                (!expected.is_empty()).then_some(expected)
            );
        }
    }

    #[test]
    fn a_key_outside_the_refs_block_or_under_another_name_is_not_taken() {
        let before = "DEEPSEEK_API_KEY: not-in-refs\nrefs:\n  OTHER: x\n";
        assert_eq!(api_key_in(before), None);
        let after = "refs:\n  OTHER: x\nother:\n  DEEPSEEK_API_KEY: not-in-refs\n";
        assert_eq!(api_key_in(after), None);
        let alike = "refs:\n  DEEPSEEK_API_KEY_BACKUP: x\n";
        assert_eq!(api_key_in(alike), None);
    }

    #[test]
    fn a_directory_without_credentials_has_no_key() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert_eq!(deepseek_api_key(dir.path())?, None);
        std::fs::write(dir.path().join(CREDENTIALS_FILE), "refs: {}\n")?;
        assert_eq!(deepseek_api_key(dir.path())?, None);
        std::fs::write(
            dir.path().join(CREDENTIALS_FILE),
            "refs:\n  DEEPSEEK_API_KEY: sk-from-file\n",
        )?;
        assert_eq!(
            deepseek_api_key(dir.path())?.as_deref(),
            Some("sk-from-file")
        );
        Ok(())
    }
}
