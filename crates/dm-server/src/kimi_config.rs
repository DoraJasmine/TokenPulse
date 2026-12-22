//! Format-preserving Kimi Code `config.toml` editor (`toml_edit`) & `models.dev` catalog cache.
//!
//! Only touches `[providers.*]`, `[models.*]`, `default_model`, and `[secondary_model]`.
//! Comments, `[hooks]`, `[permissions]`, and all unknown fields/sections are preserved verbatim.
//! Plaintext `api_key` and `env` values are NEVER returned in HTTP GET responses.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use dm_core::Tool;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::routes::AppState;

const CATALOG_CACHE_FILE: &str = "models-dev-catalog.json";
const MODELS_DEV_URL: &str = "https://models.dev/api.json";
const CATALOG_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CATALOG_BYTES: usize = 16 * 1024 * 1024;
const PROVIDER_TYPES: [&str; 6] = [
    "kimi",
    "anthropic",
    "openai",
    "openai_responses",
    "google-genai",
    "vertexai",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KimiConfigError {
    ReadOnly,
    ConfirmationRequired,
    InvalidId,
    InvalidAlias,
    InvalidProviderType,
    InvalidSpec,
    NotFound,
    ParseFailed,
    NetworkFailed,
    IoFailed,
}

impl KimiConfigError {
    const fn status(self) -> StatusCode {
        match self {
            Self::ReadOnly => StatusCode::FORBIDDEN,
            Self::ConfirmationRequired
            | Self::InvalidId
            | Self::InvalidAlias
            | Self::InvalidProviderType
            | Self::InvalidSpec => StatusCode::BAD_REQUEST,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::ParseFailed => StatusCode::UNPROCESSABLE_ENTITY,
            Self::NetworkFailed => StatusCode::BAD_GATEWAY,
            Self::IoFailed => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    const fn code(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::ConfirmationRequired => "confirmation_required",
            Self::InvalidId => "invalid_id",
            Self::InvalidAlias => "invalid_alias",
            Self::InvalidProviderType => "invalid_provider_type",
            Self::InvalidSpec => "invalid_spec",
            Self::NotFound => "not_found",
            Self::ParseFailed => "parse_failed",
            Self::NetworkFailed => "catalog_fetch_failed",
            Self::IoFailed => "io_error",
        }
    }
}

impl fmt::Display for KimiConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for KimiConfigError {}

fn into_response<T: Serialize>(res: Result<T, KimiConfigError>) -> Response {
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => (e.status(), Json(json!({ "error": e.code() }))).into_response(),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProvider {
    pub id: String,
    pub provider_type: String,
    pub base_url: Option<String>,
    pub has_api_key: bool,
    pub env_keys: Vec<String>,
    pub default_model: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiModelView {
    pub alias: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub max_context_size: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiConfigView {
    pub exists: bool,
    pub config_path: String,
    pub default_model: Option<String>,
    pub secondary_model: Option<String>,
    pub providers: Vec<RedactedProvider>,
    pub models: Vec<KimiModelView>,
    pub provider_types: &'static [&'static str],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProviderPayload {
    pub id: String,
    pub provider_type: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub default_model: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteProviderPayload {
    pub id: String,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertModelPayload {
    pub alias: String,
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub max_context_size: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDefaultsPayload {
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub secondary_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub context_limit: Option<u64>,
    #[serde(default)]
    pub output_limit: Option<u64>,
    #[serde(default)]
    pub input_cost_usd: Option<f64>,
    #[serde(default)]
    pub output_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProvider {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub api: Option<String>,
    #[serde(default)]
    pub env: Vec<String>,
    #[serde(default)]
    pub models: Vec<CatalogModel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSnapshot {
    pub source: String,
    pub fetched_at: Option<String>,
    pub providers: Vec<CatalogProvider>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 128
        && !alias.starts_with("__")
        && !alias.chars().any(char::is_control)
}

fn config_path(kimi_home: &Path) -> PathBuf {
    kimi_home.join("config.toml")
}

fn backup_kimi_config(data_dir: &Path, path: &Path) -> Result<Option<PathBuf>, KimiConfigError> {
    if !path.exists() {
        return Ok(None);
    }
    let dir = data_dir.join("backups").join("kimi");
    fs::create_dir_all(&dir).map_err(|_| KimiConfigError::IoFailed)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let dest = dir.join(format!("{ts}_config.toml"));
    fs::copy(path, &dest).map_err(|_| KimiConfigError::IoFailed)?;
    Ok(Some(dest))
}

fn atomic_write_toml(
    path: &Path,
    content: &str,
    backup: Option<&Path>,
) -> Result<(), KimiConfigError> {
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(KimiConfigError::IoFailed);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| KimiConfigError::IoFailed)?;
        if fs::symlink_metadata(parent).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(KimiConfigError::IoFailed);
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = path.with_file_name(format!(".config.toml.{ts}.tmp"));
    if fs::write(&tmp, content).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(KimiConfigError::IoFailed);
    }
    let ok =
        fs::read_to_string(&tmp).is_ok_and(|raw| raw.parse::<toml_edit::DocumentMut>().is_ok());
    if !ok {
        let _ = fs::remove_file(&tmp);
        return Err(KimiConfigError::ParseFailed);
    }
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
        if let Some(bak) = backup
            && !path.exists()
        {
            let _ = fs::copy(bak, path);
        }
        return Err(KimiConfigError::IoFailed);
    }
    Ok(())
}

pub(crate) fn read_view(kimi_home: &Path) -> Result<KimiConfigView, KimiConfigError> {
    let path = config_path(kimi_home);
    if !path.exists() {
        return Ok(KimiConfigView {
            exists: false,
            config_path: path.display().to_string(),
            default_model: None,
            secondary_model: None,
            providers: Vec::new(),
            models: Vec::new(),
            provider_types: &PROVIDER_TYPES,
        });
    }
    let text = fs::read_to_string(&path).map_err(|_| KimiConfigError::IoFailed)?;
    let root: toml::Value = if text.trim().is_empty() {
        toml::Value::Table(toml::map::Map::new())
    } else {
        toml::from_str(&text).map_err(|_| KimiConfigError::ParseFailed)?
    };

    let default_model = root
        .get("default_model")
        .and_then(toml::Value::as_str)
        .map(ToOwned::to_owned);
    let secondary_model = root
        .get("secondary_model")
        .and_then(toml::Value::as_table)
        .and_then(|t| t.get("model"))
        .and_then(toml::Value::as_str)
        .map(ToOwned::to_owned);

    let mut providers = Vec::new();
    if let Some(map) = root.get("providers").and_then(toml::Value::as_table) {
        for (id, val) in map {
            let Some(table) = val.as_table() else {
                continue;
            };
            let provider_type = table
                .get("type")
                .and_then(toml::Value::as_str)
                .unwrap_or("openai")
                .to_owned();
            let base_url = table
                .get("base_url")
                .and_then(toml::Value::as_str)
                .map(ToOwned::to_owned);
            let has_api_key = table
                .get("api_key")
                .and_then(toml::Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            let mut env_keys: Vec<String> = table
                .get("env")
                .and_then(toml::Value::as_table)
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            env_keys.sort();
            let p_default = table
                .get("default_model")
                .and_then(toml::Value::as_str)
                .map(ToOwned::to_owned);
            providers.push(RedactedProvider {
                id: id.clone(),
                provider_type,
                base_url,
                has_api_key,
                env_keys,
                default_model: p_default,
            });
        }
    }

    let mut models = Vec::new();
    if let Some(map) = root.get("models").and_then(toml::Value::as_table) {
        for (alias, val) in map {
            let Some(table) = val.as_table() else {
                continue;
            };
            models.push(KimiModelView {
                alias: alias.clone(),
                provider: table
                    .get("provider")
                    .and_then(toml::Value::as_str)
                    .map(ToOwned::to_owned),
                model: table
                    .get("model")
                    .and_then(toml::Value::as_str)
                    .map(ToOwned::to_owned),
                max_context_size: table
                    .get("max_context_size")
                    .and_then(toml::Value::as_integer),
            });
        }
    }

    Ok(KimiConfigView {
        exists: true,
        config_path: path.display().to_string(),
        default_model,
        secondary_model,
        providers,
        models,
        provider_types: &PROVIDER_TYPES,
    })
}

fn load_doc(path: &Path) -> Result<toml_edit::DocumentMut, KimiConfigError> {
    if !path.exists() {
        return Ok(toml_edit::DocumentMut::new());
    }
    let text = fs::read_to_string(path).map_err(|_| KimiConfigError::IoFailed)?;
    text.parse::<toml_edit::DocumentMut>()
        .map_err(|_| KimiConfigError::ParseFailed)
}

pub(crate) fn upsert_provider(
    kimi_home: &Path,
    data_dir: &Path,
    payload: &UpsertProviderPayload,
) -> Result<KimiConfigView, KimiConfigError> {
    let id = payload.id.trim();
    if !valid_id(id) {
        return Err(KimiConfigError::InvalidId);
    }
    let ptype = payload.provider_type.trim();
    if !PROVIDER_TYPES.contains(&ptype) {
        return Err(KimiConfigError::InvalidProviderType);
    }
    let path = config_path(kimi_home);
    let mut doc = load_doc(&path)?;
    let backup = backup_kimi_config(data_dir, &path)?;

    if !doc.contains_key("providers") {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc["providers"] = toml_edit::Item::Table(t);
    }
    let providers = doc["providers"]
        .as_table_mut()
        .ok_or(KimiConfigError::ParseFailed)?;
    if !providers.contains_key(id) {
        providers[id] = toml_edit::Item::Table(toml_edit::Table::new());
    }
    let entry = providers[id]
        .as_table_mut()
        .ok_or(KimiConfigError::ParseFailed)?;

    entry["type"] = toml_edit::value(ptype);
    if let Some(url) = payload.base_url.as_deref() {
        let trimmed = url.trim();
        if trimmed.is_empty() {
            entry.remove("base_url");
        } else {
            entry["base_url"] = toml_edit::value(trimmed);
        }
    }
    if payload.clear_api_key {
        entry.remove("api_key");
    } else if let Some(key) = payload.api_key.as_deref() {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            entry["api_key"] = toml_edit::value(trimmed);
        }
    }
    if let Some(def) = payload.default_model.as_deref() {
        let trimmed = def.trim();
        if trimmed.is_empty() {
            entry.remove("default_model");
        } else {
            entry["default_model"] = toml_edit::value(trimmed);
        }
    }

    atomic_write_toml(&path, &doc.to_string(), backup.as_deref())?;
    read_view(kimi_home)
}

pub(crate) fn delete_provider(
    kimi_home: &Path,
    data_dir: &Path,
    id: &str,
) -> Result<KimiConfigView, KimiConfigError> {
    let id = id.trim();
    if !valid_id(id) {
        return Err(KimiConfigError::InvalidId);
    }
    let path = config_path(kimi_home);
    if !path.exists() {
        return Err(KimiConfigError::NotFound);
    }
    let mut doc = load_doc(&path)?;
    let backup = backup_kimi_config(data_dir, &path)?;
    let removed = doc
        .get_mut("providers")
        .and_then(toml_edit::Item::as_table_mut)
        .and_then(|t| t.remove(id));
    if removed.is_none() {
        return Err(KimiConfigError::NotFound);
    }
    atomic_write_toml(&path, &doc.to_string(), backup.as_deref())?;
    read_view(kimi_home)
}

pub(crate) fn upsert_model(
    kimi_home: &Path,
    data_dir: &Path,
    payload: &UpsertModelPayload,
) -> Result<KimiConfigView, KimiConfigError> {
    let alias = payload.alias.trim();
    if !valid_alias(alias) {
        return Err(KimiConfigError::InvalidAlias);
    }
    let provider = payload.provider.trim();
    let model = payload.model.trim();
    if !valid_id(provider) || model.is_empty() {
        return Err(KimiConfigError::InvalidSpec);
    }
    let path = config_path(kimi_home);
    let mut doc = load_doc(&path)?;
    let backup = backup_kimi_config(data_dir, &path)?;

    if !doc.contains_key("models") {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        doc["models"] = toml_edit::Item::Table(t);
    }
    let models = doc["models"]
        .as_table_mut()
        .ok_or(KimiConfigError::ParseFailed)?;
    if !models.contains_key(alias) {
        models[alias] = toml_edit::Item::Table(toml_edit::Table::new());
    }
    let entry = models[alias]
        .as_table_mut()
        .ok_or(KimiConfigError::ParseFailed)?;
    entry["provider"] = toml_edit::value(provider);
    entry["model"] = toml_edit::value(model);
    if let Some(ctx) = payload.max_context_size {
        if ctx > 0 {
            entry["max_context_size"] = toml_edit::value(ctx);
        }
    }

    atomic_write_toml(&path, &doc.to_string(), backup.as_deref())?;
    read_view(kimi_home)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteModelPayload {
    pub alias: String,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Debug, Default, Deserialize)]
pub struct CatalogPricesQuery {
    pub q: Option<String>,
    pub limit: Option<usize>,
}

pub(crate) fn delete_model(
    kimi_home: &Path,
    data_dir: &Path,
    alias: &str,
) -> Result<KimiConfigView, KimiConfigError> {
    let alias = alias.trim();
    if !valid_alias(alias) {
        return Err(KimiConfigError::InvalidAlias);
    }
    let path = config_path(kimi_home);
    let mut doc = load_doc(&path)?;
    let backup = backup_kimi_config(data_dir, &path)?;
    if let Some(models) = doc
        .get_mut("models")
        .and_then(toml_edit::Item::as_table_mut)
    {
        models.remove(alias);
    }
    atomic_write_toml(&path, &doc.to_string(), backup.as_deref())?;
    read_view(kimi_home)
}

pub(crate) fn set_defaults(
    kimi_home: &Path,
    data_dir: &Path,
    payload: &SetDefaultsPayload,
) -> Result<KimiConfigView, KimiConfigError> {
    let path = config_path(kimi_home);
    let mut doc = load_doc(&path)?;
    let backup = backup_kimi_config(data_dir, &path)?;

    if let Some(def) = payload.default_model.as_deref() {
        let trimmed = def.trim();
        if trimmed.is_empty() {
            doc.remove("default_model");
        } else {
            doc["default_model"] = toml_edit::value(trimmed);
        }
    }
    if let Some(sec) = payload.secondary_model.as_deref() {
        let trimmed = sec.trim();
        if trimmed.is_empty() {
            doc.remove("secondary_model");
        } else {
            if !doc.contains_key("secondary_model") {
                doc["secondary_model"] = toml_edit::Item::Table(toml_edit::Table::new());
            }
            if let Some(tbl) = doc["secondary_model"].as_table_mut() {
                tbl["model"] = toml_edit::value(trimmed);
            }
        }
    }

    atomic_write_toml(&path, &doc.to_string(), backup.as_deref())?;
    read_view(kimi_home)
}

/// Strip a raw `models.dev/api.json` or snapshot JSON down to our safe whitelisted schema.
pub(crate) fn parse_models_dev_catalog(
    raw: &Value,
) -> Result<Vec<CatalogProvider>, KimiConfigError> {
    let mut providers = Vec::new();
    if let Some(arr) = raw.get("providers").and_then(Value::as_array) {
        for item in arr {
            if let Some(p) = parse_provider_obj(item, None) {
                providers.push(p);
            }
        }
    } else if let Some(map) = raw.as_object() {
        for (id, item) in map {
            if let Some(p) = parse_provider_obj(item, Some(id)) {
                providers.push(p);
            }
        }
    } else {
        return Err(KimiConfigError::ParseFailed);
    }
    providers.sort_by_key(|a| a.name.to_lowercase());
    Ok(providers)
}

fn parse_provider_obj(item: &Value, fallback_id: Option<&str>) -> Option<CatalogProvider> {
    let obj = item.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .or(fallback_id)?
        .trim()
        .to_owned();
    if id.is_empty() {
        return None;
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&id)
        .trim()
        .to_owned();
    let api = obj
        .get("api")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(ToOwned::to_owned);
    let env = obj
        .get("env")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut models = Vec::new();
    if let Some(map) = obj.get("models").and_then(Value::as_object) {
        for (mid, mval) in map {
            let Some(mobj) = mval.as_object() else {
                continue;
            };
            let model_id = mobj
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or(mid)
                .to_owned();
            let model_name = mobj
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&model_id)
                .to_owned();
            let context_limit = mobj
                .get("limit")
                .and_then(|l| l.get("context"))
                .and_then(Value::as_u64);
            let output_limit = mobj
                .get("limit")
                .and_then(|l| l.get("output"))
                .and_then(Value::as_u64);
            let input_cost_usd = mobj
                .get("cost")
                .and_then(|c| c.get("input"))
                .and_then(Value::as_f64);
            let output_cost_usd = mobj
                .get("cost")
                .and_then(|c| c.get("output"))
                .and_then(Value::as_f64);
            models.push(CatalogModel {
                id: model_id,
                name: model_name,
                context_limit,
                output_limit,
                input_cost_usd,
                output_cost_usd,
            });
        }
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    Some(CatalogProvider {
        id,
        name,
        api,
        env,
        models,
    })
}

fn curated_fallback_catalog() -> CatalogSnapshot {
    CatalogSnapshot {
        source: "builtin-fallback".to_owned(),
        fetched_at: None,
        providers: vec![
            CatalogProvider {
                id: "moonshotai".into(),
                name: "Moonshot AI (Kimi)".into(),
                api: Some("https://api.moonshot.cn/v1".into()),
                env: vec!["MOONSHOT_API_KEY".into()],
                models: vec![CatalogModel {
                    id: "kimi-k2.5".into(),
                    name: "Kimi K2.5".into(),
                    context_limit: Some(256_000),
                    output_limit: Some(64_000),
                    input_cost_usd: Some(0.60),
                    output_cost_usd: Some(2.50),
                }],
            },
            CatalogProvider {
                id: "anthropic".into(),
                name: "Anthropic".into(),
                api: Some("https://api.anthropic.com".into()),
                env: vec!["ANTHROPIC_API_KEY".into()],
                models: vec![CatalogModel {
                    id: "claude-sonnet-4-5".into(),
                    name: "Claude Sonnet 4.5".into(),
                    context_limit: Some(200_000),
                    output_limit: Some(64_000),
                    input_cost_usd: Some(3.0),
                    output_cost_usd: Some(15.0),
                }],
            },
            CatalogProvider {
                id: "openai".into(),
                name: "OpenAI".into(),
                api: Some("https://api.openai.com/v1".into()),
                env: vec!["OPENAI_API_KEY".into()],
                models: vec![CatalogModel {
                    id: "gpt-5".into(),
                    name: "GPT-5".into(),
                    context_limit: Some(400_000),
                    output_limit: Some(128_000),
                    input_cost_usd: Some(1.25),
                    output_cost_usd: Some(10.0),
                }],
            },
            CatalogProvider {
                id: "deepseek".into(),
                name: "DeepSeek".into(),
                api: Some("https://api.deepseek.com/v1".into()),
                env: vec!["DEEPSEEK_API_KEY".into()],
                models: vec![CatalogModel {
                    id: "deepseek-chat".into(),
                    name: "DeepSeek Chat".into(),
                    context_limit: Some(128_000),
                    output_limit: Some(8_192),
                    input_cost_usd: Some(0.28),
                    output_cost_usd: Some(0.42),
                }],
            },
        ],
    }
}

pub(crate) fn load_catalog(data_dir: &Path) -> CatalogSnapshot {
    let cache_path = data_dir.join(CATALOG_CACHE_FILE);
    if let Ok(raw) = fs::read_to_string(&cache_path) {
        if let Ok(snap) = serde_json::from_str::<CatalogSnapshot>(&raw) {
            if !snap.providers.is_empty() {
                return snap;
            }
        }
    }
    curated_fallback_catalog()
}

pub(crate) async fn refresh_catalog_from_url(
    data_dir: &Path,
    url: &str,
) -> Result<CatalogSnapshot, KimiConfigError> {
    let is_loopback = url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
    let mut builder = reqwest::Client::builder().timeout(CATALOG_TIMEOUT);
    if is_loopback {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|_| KimiConfigError::NetworkFailed)?;
    let resp = client
        .get(url)
        .header(
            "User-Agent",
            format!("TokenPulse/{}", env!("CARGO_PKG_VERSION")),
        )
        .send()
        .await
        .map_err(|_| KimiConfigError::NetworkFailed)?;
    if !resp.status().is_success() {
        return Err(KimiConfigError::NetworkFailed);
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|_| KimiConfigError::NetworkFailed)?;
    if bytes.len() > MAX_CATALOG_BYTES {
        return Err(KimiConfigError::ParseFailed);
    }
    let raw: Value = serde_json::from_slice(&bytes).map_err(|_| KimiConfigError::ParseFailed)?;
    let providers = parse_models_dev_catalog(&raw)?;
    if providers.is_empty() {
        return Err(KimiConfigError::ParseFailed);
    }
    let snap = CatalogSnapshot {
        source: "models.dev".to_owned(),
        fetched_at: Some(Utc::now().to_rfc3339()),
        providers,
    };
    fs::create_dir_all(data_dir).map_err(|_| KimiConfigError::IoFailed)?;
    let cache_path = data_dir.join(CATALOG_CACHE_FILE);
    let tmp = data_dir.join(".models-dev-catalog.json.tmp");
    let serialized = serde_json::to_string(&snap).map_err(|_| KimiConfigError::IoFailed)?;
    fs::write(&tmp, serialized).map_err(|_| KimiConfigError::IoFailed)?;
    fs::rename(&tmp, &cache_path).map_err(|_| KimiConfigError::IoFailed)?;
    Ok(snap)
}

fn kimi_local_home(state: &AppState) -> Result<PathBuf, KimiConfigError> {
    let snap = state.usage.snapshot();
    if let Some(root) = snap.source_roots.get(&Tool::KimiCode).and_then(|roots| {
        roots
            .iter()
            .find(|r| !r.starts_with(r"\\wsl.localhost\") && !r.starts_with(r"\\wsl$\"))
    }) {
        return Ok(PathBuf::from(root));
    }
    dirs::home_dir()
        .map(|h| h.join(".kimi"))
        .ok_or(KimiConfigError::NotFound)
}

pub async fn config_get(State(state): State<Arc<AppState>>) -> Response {
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        read_view(&home)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn provider_upsert_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<UpsertProviderPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ReadOnly));
    }
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        let data_dir = state.usage.snapshot().data_dir;
        upsert_provider(&home, &data_dir, &payload)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn provider_delete_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<DeleteProviderPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ReadOnly));
    }
    if !payload.confirm {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ConfirmationRequired));
    }
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        let data_dir = state.usage.snapshot().data_dir;
        delete_provider(&home, &data_dir, &payload.id)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn model_upsert_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<UpsertModelPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ReadOnly));
    }
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        let data_dir = state.usage.snapshot().data_dir;
        upsert_model(&home, &data_dir, &payload)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn model_delete_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<DeleteModelPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ReadOnly));
    }
    if !payload.confirm {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ConfirmationRequired));
    }
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        let data_dir = state.usage.snapshot().data_dir;
        delete_model(&home, &data_dir, &payload.alias)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn catalog_prices_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<CatalogPricesQuery>,
) -> impl IntoResponse {
    let data_dir = state.usage.snapshot().data_dir;
    let snap = tokio::task::spawn_blocking(move || load_catalog(&data_dir))
        .await
        .unwrap_or_else(|_| curated_fallback_catalog());
    let q = params.q.unwrap_or_default().trim().to_ascii_lowercase();
    let limit = params.limit.unwrap_or(80).clamp(1, 200);
    let mut rows = Vec::new();
    for prov in &snap.providers {
        for m in &prov.models {
            if m.input_cost_usd.is_none() && m.output_cost_usd.is_none() {
                continue;
            }
            if !q.is_empty()
                && !m.id.to_ascii_lowercase().contains(&q)
                && !m.name.to_ascii_lowercase().contains(&q)
                && !prov.id.to_ascii_lowercase().contains(&q)
                && !prov.name.to_ascii_lowercase().contains(&q)
            {
                continue;
            }
            rows.push(json!({
                "id": m.id,
                "name": m.name,
                "provider": prov.id,
                "providerName": prov.name,
                "inputUsd": m.input_cost_usd,
                "outputUsd": m.output_cost_usd,
                "contextLimit": m.context_limit,
            }));
            if rows.len() >= limit {
                break;
            }
        }
        if rows.len() >= limit {
            break;
        }
    }
    Json(json!({
        "source": snap.source,
        "fetchedAt": snap.fetched_at,
        "items": rows,
    }))
}

pub async fn defaults_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SetDefaultsPayload>,
) -> Response {
    if state.usage.is_legacy() {
        return into_response::<KimiConfigView>(Err(KimiConfigError::ReadOnly));
    }
    let res = tokio::task::spawn_blocking(move || {
        let home = kimi_local_home(&state)?;
        let data_dir = state.usage.snapshot().data_dir;
        set_defaults(&home, &data_dir, &payload)
    })
    .await
    .unwrap_or(Err(KimiConfigError::IoFailed));
    into_response(res)
}

pub async fn catalog_get(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let data_dir = state.usage.snapshot().data_dir;
    let snap = tokio::task::spawn_blocking(move || load_catalog(&data_dir))
        .await
        .unwrap_or_else(|_| curated_fallback_catalog());
    // Return lightweight summary + searchable providers (cap to keep response crisp).
    let by_provider: BTreeMap<String, usize> = snap
        .providers
        .iter()
        .map(|p| (p.id.clone(), p.models.len()))
        .collect();
    Json(json!({
        "source": snap.source,
        "fetchedAt": snap.fetched_at,
        "providerCount": snap.providers.len(),
        "modelCounts": by_provider,
        "providers": snap.providers,
    }))
}

pub async fn catalog_refresh_post(State(state): State<Arc<AppState>>) -> Response {
    if state.usage.is_legacy() {
        return into_response::<CatalogSnapshot>(Err(KimiConfigError::ReadOnly));
    }
    let data_dir = state.usage.snapshot().data_dir;
    into_response(refresh_catalog_from_url(&data_dir, MODELS_DEV_URL).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::routing::get;
    use tokio::net::TcpListener;

    #[test]
    fn kimi_toml_edit_preserves_comments_hooks_permissions_and_secrets() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let kimi_home = dir.path().join("kimi");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&kimi_home)?;
        fs::create_dir_all(&data_dir)?;

        let cfg = kimi_home.join("config.toml");
        fs::write(
            &cfg,
            concat!(
                "# User top comment\n",
                "default_model = \"k2\"\n\n",
                "[hooks]\n",
                "pre_tool = \"echo hi\"\n\n",
                "[permissions]\n",
                "allow_shell = true\n\n",
                "[providers.moon]\n",
                "type = \"kimi\"\n",
                "api_key = \"sk-secret-kimi-999\"\n",
                "base_url = \"https://api.moonshot.cn/v1\"\n",
            ),
        )?;

        // View must NEVER echo api_key
        let view = read_view(&kimi_home)?;
        assert_eq!(view.providers.len(), 1);
        assert!(view.providers[0].has_api_key);
        assert!(!serde_json::to_string(&view)?.contains("sk-secret-kimi-999"));

        // Edit provider base_url without sending api_key -> secret preserved!
        upsert_provider(
            &kimi_home,
            &data_dir,
            &UpsertProviderPayload {
                id: "moon".into(),
                provider_type: "kimi".into(),
                base_url: Some("https://api.moonshot.ai/v1".into()),
                api_key: None,
                clear_api_key: false,
                default_model: Some("kimi-k2.5".into()),
            },
        )?;
        upsert_model(
            &kimi_home,
            &data_dir,
            &UpsertModelPayload {
                alias: "k25".into(),
                provider: "moon".into(),
                model: "kimi-k2.5".into(),
                max_context_size: Some(256_000),
            },
        )?;
        set_defaults(
            &kimi_home,
            &data_dir,
            &SetDefaultsPayload {
                default_model: Some("k25".into()),
                secondary_model: Some("k2".into()),
            },
        )?;

        let saved = fs::read_to_string(&cfg)?;
        assert!(saved.contains("# User top comment"));
        assert!(saved.contains("[hooks]"));
        assert!(saved.contains("pre_tool = \"echo hi\""));
        assert!(saved.contains("[permissions]"));
        assert!(saved.contains("allow_shell = true"));
        assert!(saved.contains("sk-secret-kimi-999"));
        assert!(saved.contains("https://api.moonshot.ai/v1"));
        assert!(saved.contains("[secondary_model]"));
        Ok(())
    }

    #[tokio::test]
    async fn catalog_falls_back_on_corrupt_cache_and_refreshes_with_whitelist() -> anyhow::Result<()>
    {
        let dir = tempfile::tempdir()?;
        fs::write(dir.path().join(CATALOG_CACHE_FILE), "{not-valid-json")?;
        let fallback = load_catalog(dir.path());
        assert_eq!(fallback.source, "builtin-fallback");
        assert!(!fallback.providers.is_empty());

        let app = Router::new().route(
            "/api.json",
            get(|| async {
                Json(json!({
                    "openai": {
                        "id": "openai",
                        "name": "OpenAI",
                        "api": "https://api.openai.com/v1",
                        "env": ["OPENAI_API_KEY"],
                        "unexpectedScript": "<script>alert(1)</script>",
                        "models": {
                            "gpt-5": {
                                "id": "gpt-5",
                                "name": "GPT-5",
                                "limit": { "context": 400_000, "output": 128_000 },
                                "cost": { "input": 1.25, "output": 10.0 }
                            }
                        }
                    }
                }))
            }),
        );
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let addr = listener.local_addr()?;
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let snap = refresh_catalog_from_url(dir.path(), &format!("http://{addr}/api.json"))
            .await
            .unwrap();
        srv.abort();
        assert_eq!(snap.source, "models.dev");
        assert_eq!(snap.providers.len(), 1);
        assert_eq!(snap.providers[0].id, "openai");
        assert!(!serde_json::to_string(&snap)?.contains("unexpectedScript"));

        let reloaded = load_catalog(dir.path());
        assert_eq!(reloaded.source, "models.dev");
        Ok(())
    }
}
