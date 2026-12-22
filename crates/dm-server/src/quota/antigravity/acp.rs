//! Non-interactive membership lookup. Only initialize and authenticate are sent.
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::identity::{Context, FORCE_FILE};

const TTL: i64 = 6 * 3600;
const CACHE: &str = "antigravity-cli-membership.json";
const MAX_BYTES: u64 = 256 * 1024;
const MAX_LINES: usize = 128;

pub(super) fn command(bin: &Path, ctx: &Context) -> Command {
    let mut cmd = Command::new(bin);
    // Keep only runtime essentials. In particular do not inherit API keys,
    // gateway settings, project overrides, or an alternate config directory.
    cmd.env_clear();
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.env("HOME", &ctx.home)
        .env("USERPROFILE", &ctx.home)
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("BROWSER", "false")
        .current_dir(&ctx.home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if ctx.file_mode {
        cmd.env(FORCE_FILE, "1");
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    cmd
}

#[derive(Debug, PartialEq, Eq)]
enum AuthReply {
    Tier(String),
    NotSignedIn,
}

async fn exchange(
    input: &mut (impl AsyncWrite + Unpin),
    output: impl AsyncRead + Unpin,
) -> Option<AuthReply> {
    let mut lines = BufReader::new(output.take(MAX_BYTES + 1)).lines();
    let mut remaining = MAX_LINES;
    for (id, request) in [
        (
            1,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}"#,
        ),
        (
            2,
            r#"{"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"oauth-personal"}}"#,
        ),
    ] {
        input.write_all(request.as_bytes()).await.ok()?;
        input.write_all(b"\n").await.ok()?;
        input.flush().await.ok()?;
        let result = loop {
            remaining = remaining.checked_sub(1)?;
            let line = lines.next_line().await.ok()??;
            if lines.get_ref().get_ref().limit() == 0 && lines.get_ref().buffer().is_empty() {
                return None;
            }
            let Ok(reply) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if reply["jsonrpc"] != "2.0" || reply["id"] != id || reply.get("method").is_some() {
                continue;
            }
            if id == 2
                && [
                    "/error/code",
                    "/error/message",
                    "/error/data/reason",
                    "/result/status",
                ]
                .iter()
                .any(|path| {
                    reply
                        .pointer(path)
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.eq_ignore_ascii_case("not_signed_in"))
                })
            {
                return Some(AuthReply::NotSignedIn);
            }
            if reply.get("error").is_some() {
                return None;
            }
            let result = reply.get("result")?;
            if result["cancelled"] == true
                || result["canceled"] == true
                || result["outcome"] == "cancelled"
                || result
                    .pointer("/outcome/outcome")
                    .is_some_and(|v| v == "cancelled")
            {
                return None;
            }
            break result.clone();
        };
        if id == 1 {
            if result["protocolVersion"] != 1
                || !result["agentCapabilities"].is_object()
                || !result["authMethods"]
                    .as_array()?
                    .iter()
                    .any(|method| method["id"] == "oauth-personal")
            {
                return None;
            }
        } else {
            let tier = result.pointer("/_meta/antigravity/tier")?;
            return super::normalize_tier(tier, None).map(AuthReply::Tier);
        }
    }
    None
}

async fn probe(ctx: &Context) -> Option<AuthReply> {
    if !ctx.can_authenticate {
        return None;
    }
    for bin in super::agy_binary_candidates() {
        // A shell wrapper could outlive the process we own.
        #[cfg(windows)]
        if bin.extension().is_none_or(|ext| ext != "exe") {
            continue;
        }
        let mut child = match command(&bin, ctx).arg("acp").stdin(Stdio::piped()).spawn() {
            Ok(child) => child,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let result = tokio::time::timeout(Duration::from_secs(7), async {
            let mut stdin = child.stdin.take()?;
            exchange(&mut stdin, child.stdout.take()?).await
        })
        .await
        .ok()
        .flatten();
        // kill() waits as well. kill_on_drop covers cancellation of this future.
        let _ = child.kill().await;
        return result;
    }
    None
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Membership {
    fingerprint: String,
    attempted: i64,
    succeeded: i64,
    failures: u32,
    plan: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct MembershipMap {
    entries: BTreeMap<String, Membership>,
}

impl MembershipMap {
    fn read_all(data: &Path) -> Self {
        let Ok(raw) = std::fs::read(data.join(CACHE)) else {
            return Self::default();
        };
        if let Ok(map) = serde_json::from_slice::<Self>(&raw) {
            return map;
        }
        // Backward-compatible upgrade from legacy single-slot `Membership` JSON.
        if let Ok(single) = serde_json::from_slice::<Membership>(&raw)
            && !single.fingerprint.is_empty()
        {
            let mut entries = BTreeMap::new();
            entries.insert(single.fingerprint.clone(), single);
            return Self { entries };
        }
        Self::default()
    }
}

impl Membership {
    fn load(data: &Path, ctx: &Context) -> Self {
        if !ctx.can_authenticate {
            return Self {
                fingerprint: ctx.fingerprint.clone(),
                ..Self::default()
            };
        }
        MembershipMap::read_all(data)
            .entries
            .remove(&ctx.fingerprint)
            .filter(|m| m.fingerprint == ctx.fingerprint)
            .unwrap_or_else(|| Self {
                fingerprint: ctx.fingerprint.clone(),
                ..Self::default()
            })
    }

    fn save(&self, data: &Path) {
        let mut map = MembershipMap::read_all(data);
        map.entries.insert(self.fingerprint.clone(), self.clone());
        super::super::write_cache(&data.join(CACHE), &map);
    }

    fn due(&self, now: i64, force: bool) -> bool {
        let delay = if force {
            60
        } else if self.failures == 0 {
            TTL
        } else {
            (900_i64 << (self.failures - 1).min(5)).min(TTL)
        };
        self.attempted == 0 || now.saturating_sub(self.attempted) >= delay
    }

    fn record(&mut self, now: i64, plan: Option<String>) {
        self.attempted = now;
        if plan.is_some() {
            self.plan = plan;
            self.succeeded = now;
            self.failures = 0;
        } else {
            self.failures = self.failures.saturating_add(1);
        }
    }

    // TTL controls refresh attempts. The last successful tier stays bound to the
    // verified fingerprint even when the next ACP exchange fails.
    fn last_plan(self) -> Option<String> {
        self.plan
    }
}

pub(super) fn cached(data: &Path, ctx: &Context) -> Option<String> {
    Membership::load(data, ctx).last_plan()
}

pub(super) async fn membership(
    data: &Path,
    ctx: &Context,
    force: bool,
) -> Result<Option<String>, super::CliError> {
    if !ctx.can_authenticate {
        return Ok(None);
    }
    let mut cache = Membership::load(data, ctx);
    if cache.due(Utc::now().timestamp(), force) {
        let reply = probe(ctx).await;
        if Context::for_home(&ctx.home, data) != *ctx {
            return Err(super::CliError::Unavailable);
        }
        let plan = match reply {
            Some(AuthReply::Tier(tier)) => Some(tier),
            Some(AuthReply::NotSignedIn) => return Err(super::CliError::NotSignedIn),
            None => None,
        };
        cache.record(Utc::now().timestamp(), plan);
        cache.save(data);
    }
    Ok(cache.last_plan())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn exchange_extracts_normalized_ultra_5x_tier() {
        let replies = concat!(
            "{\"jsonrpc\":\"2.0\",\"method\":\"log\",\"params\":{\"msg\":\"boot\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{},\"authMethods\":[{\"id\":\"oauth-personal\"}]}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"_meta\":{\"antigravity\":{\"tier\":{\"name\":\"Google AI Ultra\",\"id\":\"g1-ultra-lite-tier\"}}}}}\n"
        );
        let mut sent = Vec::new();
        let tier = exchange(&mut sent, replies.as_bytes()).await;
        assert_eq!(tier, Some(AuthReply::Tier("Google AI Ultra 5x".into())));
        let sent_text = String::from_utf8(sent).expect("utf8 jsonrpc");
        assert!(sent_text.contains("\"method\":\"initialize\""));
        assert!(sent_text.contains("\"method\":\"authenticate\""));
    }

    #[tokio::test]
    async fn exchange_rejects_cancelled_or_error_replies() {
        let replies = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentCapabilities\":{},\"authMethods\":[{\"id\":\"oauth-personal\"}]}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"outcome\":\"cancelled\"}}\n"
        );
        let mut sent = Vec::new();
        assert_eq!(exchange(&mut sent, replies.as_bytes()).await, None);
        let signed_out = replies.replace(
            r#""result":{"outcome":"cancelled"}"#,
            r#""error":{"message":"not_signed_in"}"#,
        );
        assert_eq!(
            exchange(&mut sent, signed_out.as_bytes()).await,
            Some(AuthReply::NotSignedIn)
        );
    }

    #[test]
    fn membership_backoff_scales_and_resets_on_success() {
        let mut m = Membership::default();
        assert!(m.due(1000, false));
        m.record(1000, None);
        assert_eq!(m.failures, 1);
        assert!(!m.due(1899, false));
        assert!(m.due(1900, false));
        m.record(1900, None);
        assert_eq!(m.failures, 2);
        assert!(!m.due(3699, false));
        assert!(m.due(3700, false));
        m.record(3700, Some("Google AI Ultra 5x".into()));
        assert_eq!(m.failures, 0);
        assert!(!m.due(3700 + TTL - 1, false));
        assert!(m.due(3700 + TTL, false));
        m.record(3700 + TTL, None);
        assert_eq!(m.last_plan().as_deref(), Some("Google AI Ultra 5x"));
    }
}
