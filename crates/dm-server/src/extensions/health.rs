//! Bounded MCP JSON-RPC 2.0 health checks (stdio & HTTP/SSE) against local configured servers.

use std::process::Stdio;
use std::time::{Duration, Instant};

use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::time::timeout;

use super::mcp::{self, ResolvedLocalSpec};
use super::{ExtError, ExtensionRoots};

const MAX_STDIO_BYTES: usize = 64 * 1024;
const MAX_HTTP_BYTES: usize = 128 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 3_500;
const MAX_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHealthPayload {
    pub tool: String,
    pub name: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHealthResult {
    pub ok: bool,
    pub verified: bool,
    pub transport: String,
    pub latency_ms: u64,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub tool_count: Option<usize>,
    pub http_status: Option<u16>,
    pub detail: String,
}

pub(crate) async fn probe_local_server(
    roots: &ExtensionRoots,
    payload: &McpHealthPayload,
) -> Result<McpHealthResult, ExtError> {
    let name = payload.name.trim();
    if !mcp::valid_server_name(name) {
        return Err(ExtError::InvalidName);
    }
    let spec = mcp::load_resolved_spec(
        roots,
        &payload.tool,
        name,
        payload.scope.as_deref(),
        payload.project_path.as_deref(),
    )?;
    let timeout_ms = payload
        .timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(500, MAX_TIMEOUT_MS);
    let result = if spec.transport == "stdio" {
        probe_stdio(&spec, Duration::from_millis(timeout_ms)).await
    } else {
        probe_http(&spec, Duration::from_millis(timeout_ms)).await
    };
    Ok(result)
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn parse_rpc_line(line: &str) -> Option<Value> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let payload = trimmed.strip_prefix("data:").map_or(trimmed, str::trim);
    if !payload.starts_with('{') {
        return None;
    }
    let obj = serde_json::from_str::<Value>(payload).ok()?;
    if obj.get("jsonrpc").and_then(Value::as_str) == Some("2.0")
        && (obj.get("result").is_some() || obj.get("error").is_some())
    {
        Some(obj)
    } else {
        None
    }
}

fn parse_rpc_body(text: &str) -> Option<Value> {
    for line in text.lines() {
        if let Some(obj) = parse_rpc_line(line) {
            return Some(obj);
        }
    }
    None
}

async fn kill_process_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[allow(clippy::too_many_lines)]
pub(crate) async fn probe_stdio(spec: &ResolvedLocalSpec, limit: Duration) -> McpHealthResult {
    let started = Instant::now();
    let mut cmd = Command::new(&spec.target);
    cmd.args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW prevents flashing console windows on desktop
        cmd.creation_flags(0x0800_0000);
    }
    if let Some(cwd) = spec.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
        cmd.current_dir(cwd);
    }
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let detail = if err.kind() == std::io::ErrorKind::NotFound {
                "command_not_found".to_owned()
            } else {
                format!("spawn_error: {}", err.kind())
            };
            return McpHealthResult {
                ok: false,
                verified: false,
                transport: "stdio".to_owned(),
                latency_ms: elapsed_ms(started),
                server_name: None,
                server_version: None,
                tool_count: None,
                http_status: None,
                detail,
            };
        }
    };

    let Some(mut stdin) = child.stdin.take() else {
        kill_process_tree(&mut child).await;
        return McpHealthResult {
            ok: false,
            verified: false,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "stdin_unavailable".to_owned(),
        };
    };
    let Some(stdout) = child.stdout.take() else {
        kill_process_tree(&mut child).await;
        return McpHealthResult {
            ok: false,
            verified: false,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "stdout_unavailable".to_owned(),
        };
    };
    // Drain stderr boundedly in background so server never blocks on a full pipe.
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut limited = stderr.take(MAX_STDIO_BYTES as u64);
            let mut sink = Vec::new();
            let _ = limited.read_to_end(&mut sink).await;
        });
    }

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "TokenPulse", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let init_line = format!("{init_req}\n");
    if stdin.write_all(init_line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
        kill_process_tree(&mut child).await;
        return McpHealthResult {
            ok: false,
            verified: false,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "stdin_write_failed".to_owned(),
        };
    }

    let mut reader = BufReader::new(stdout.take(MAX_STDIO_BYTES as u64)).lines();
    let handshake = timeout(limit, async {
        let mut server_name = None;
        let mut server_version = None;
        let mut got_init = false;
        let mut tool_count = None;

        while let Ok(Some(line)) = reader.next_line().await {
            let Some(rpc) = parse_rpc_line(&line) else {
                continue;
            };
            let id = rpc.get("id").and_then(Value::as_i64);
            if !got_init && id == Some(1) {
                got_init = true;
                if let Some(info) = rpc.get("result").and_then(|r| r.get("serverInfo")) {
                    server_name = info
                        .get("name")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    server_version = info
                        .get("version")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized"
                });
                let list_req = json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/list",
                    "params": {}
                });
                let batch = format!("{notif}\n{list_req}\n");
                if stdin.write_all(batch.as_bytes()).await.is_err() || stdin.flush().await.is_err()
                {
                    break;
                }
            } else if got_init && id == Some(2) {
                tool_count = rpc
                    .get("result")
                    .and_then(|r| r.get("tools"))
                    .and_then(Value::as_array)
                    .map(Vec::len);
                break;
            }
        }
        (got_init, server_name, server_version, tool_count)
    })
    .await;

    kill_process_tree(&mut child).await;

    match handshake {
        Ok((true, server_name, server_version, tool_count)) => McpHealthResult {
            ok: true,
            verified: true,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name,
            server_version,
            tool_count,
            http_status: None,
            detail: "mcp_ready".to_owned(),
        },
        Ok((false, _, _, _)) => McpHealthResult {
            ok: false,
            verified: false,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "no_rpc_response".to_owned(),
        },
        Err(_) => McpHealthResult {
            ok: false,
            verified: false,
            transport: "stdio".to_owned(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "timeout".to_owned(),
        },
    }
}

#[allow(clippy::too_many_lines)]
pub(crate) async fn probe_http(spec: &ResolvedLocalSpec, limit: Duration) -> McpHealthResult {
    let started = Instant::now();
    let is_loopback = reqwest::Url::parse(&spec.target).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some_and(|host| {
                let h = host.trim_matches(['[', ']']);
                h.eq_ignore_ascii_case("localhost")
                    || h.parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            })
    });
    let mut builder = reqwest::Client::builder()
        .timeout(limit)
        .redirect(reqwest::redirect::Policy::none());
    if is_loopback {
        builder = builder.no_proxy();
    }
    let Ok(client) = builder.build() else {
        return McpHealthResult {
            ok: false,
            verified: false,
            transport: spec.transport.clone(),
            latency_ms: elapsed_ms(started),
            server_name: None,
            server_version: None,
            tool_count: None,
            http_status: None,
            detail: "http_client_error".to_owned(),
        };
    };

    let mut headers = HeaderMap::new();
    for (k, v) in &spec.headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );

    let init_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "TokenPulse", "version": env!("CARGO_PKG_VERSION") }
        }
    });

    let resp = match client
        .post(&spec.target)
        .headers(headers.clone())
        .json(&init_body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let detail = if err.is_timeout() {
                "timeout".to_owned()
            } else {
                "unreachable".to_owned()
            };
            return McpHealthResult {
                ok: false,
                verified: false,
                transport: spec.transport.clone(),
                latency_ms: elapsed_ms(started),
                server_name: None,
                server_version: None,
                tool_count: None,
                http_status: None,
                detail,
            };
        }
    };

    let status = resp.status().as_u16();
    let session_id = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);

    if resp.status().is_success() {
        let mut resp = resp;
        let mut bytes = Vec::new();
        while bytes.len() < MAX_HTTP_BYTES {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let take = (MAX_HTTP_BYTES - bytes.len()).min(chunk.len());
                    bytes.extend_from_slice(&chunk[..take]);
                }
                Ok(None) | Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let rpc = parse_rpc_body(&text);
        let info = rpc
            .as_ref()
            .and_then(|v| v.get("result"))
            .and_then(|r| r.get("serverInfo"));
        let server_name = info
            .and_then(|i| i.get("name"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let server_version = info
            .and_then(|i| i.get("version"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let verified = rpc.as_ref().and_then(|v| v.get("result")).is_some();

        let mut tool_count = None;
        if verified {
            if let Some(sid) = session_id {
                if let Ok(val) = HeaderValue::from_str(&sid) {
                    headers.insert(HeaderName::from_static("mcp-session-id"), val);
                }
            }
            let _ = client
                .post(&spec.target)
                .headers(headers.clone())
                .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
                .send()
                .await;
            if let Ok(list_resp) = client
                .post(&spec.target)
                .headers(headers)
                .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }))
                .send()
                .await
            {
                if list_resp.status().is_success() {
                    let lb = list_resp.bytes().await.unwrap_or_default();
                    let lcap = &lb[..lb.len().min(MAX_HTTP_BYTES)];
                    let ltxt = String::from_utf8_lossy(lcap);
                    if let Some(list_rpc) = parse_rpc_body(&ltxt) {
                        tool_count = list_rpc
                            .get("result")
                            .and_then(|r| r.get("tools"))
                            .and_then(Value::as_array)
                            .map(Vec::len);
                    }
                }
            }
        }

        return McpHealthResult {
            ok: true,
            verified,
            transport: spec.transport.clone(),
            latency_ms: elapsed_ms(started),
            server_name,
            server_version,
            tool_count,
            http_status: Some(status),
            detail: if verified {
                "mcp_ready".to_owned()
            } else {
                format!("http_{status}")
            },
        };
    }

    if matches!(status, 404 | 405 | 501) {
        if let Ok(get_resp) = client.get(&spec.target).headers(headers).send().await {
            let gstatus = get_resp.status().as_u16();
            return McpHealthResult {
                ok: gstatus < 500,
                verified: false,
                transport: spec.transport.clone(),
                latency_ms: elapsed_ms(started),
                server_name: None,
                server_version: None,
                tool_count: None,
                http_status: Some(gstatus),
                detail: if matches!(gstatus, 401 | 403) {
                    "http_auth_required".to_owned()
                } else {
                    format!("http_{gstatus}")
                },
            };
        }
    }

    McpHealthResult {
        ok: status < 500,
        verified: false,
        transport: spec.transport.clone(),
        latency_ms: elapsed_ms(started),
        server_name: None,
        server_version: None,
        tool_count: None,
        http_status: Some(status),
        detail: if matches!(status, 401 | 403) {
            "http_auth_required".to_owned()
        } else {
            format!("http_{status}")
        },
    }
}
