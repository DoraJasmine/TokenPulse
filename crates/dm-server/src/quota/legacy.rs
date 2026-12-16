//! One-time import of the pre-SQLite quota files. Files are read-only here.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use anyhow::Result;
use dm_store::quota_db::{
    AccountLifecycle, AccountRecord, LaneId, LaneRecord, LegacyImport, ProbeHealth,
    QuarantineRecord, QuotaStore,
};
use serde_json::Value;

use super::identity::{AccountIdentity, ingest_account};
use super::{ProviderQuota, QuotaSample, antigravity};

pub(super) fn migrate(store: &QuotaStore, data_dir: &Path) -> Result<bool> {
    let batch = read_legacy(data_dir);
    let imported = store.import_legacy_once(&batch)?;
    if imported {
        import_settings(store, data_dir)?;
    }
    Ok(imported)
}

fn read_snapshot(path: &Path) -> Option<ProviderQuota> {
    let quota: ProviderQuota = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (quota.available && !quota.windows.is_empty()).then_some(quota)
}

fn lane(quota: &ProviderQuota, id: impl Into<String>) -> LaneId {
    LaneId {
        provider: quota.provider.clone(),
        device_id: "local".to_owned(),
        lane_id: id.into(),
    }
}

fn add_account(
    accounts: &mut BTreeMap<(String, String), AccountRecord>,
    lanes: &mut Vec<LaneRecord>,
    quota: &ProviderQuota,
    lane_id: Option<String>,
    lifecycle: AccountLifecycle,
) {
    if lane_id.is_some()
        && ingest_account(
            "local",
            &quota.provider,
            &quota.account_key,
            quota.source.as_deref(),
        )
        .is_err()
    {
        return;
    }
    let lane_id = lane_id.unwrap_or_else(|| match quota.source.as_deref() {
        Some("cli-hub-rpc") => format!("cli-hub:legacy:{}", quota.account_key),
        Some("agy-cli") => "agy-cli".to_owned(),
        _ => format!("{}:archived", quota.provider),
    });
    let lane = lane(quota, lane_id);
    let mut candidate =
        super::store::account_from_provider(quota, &lane, lifecycle, ProbeHealth::Stale);
    let key = (quota.provider.clone(), quota.account_key.clone());
    let active_lane = (lifecycle == AccountLifecycle::Active).then(|| LaneRecord {
        lane: lane.clone(),
        canonical_key: Some(quota.account_key.clone()),
        last_error_reason: Some("migrated".to_owned()),
        last_error_message: None,
        updated_at_ms: candidate.last_seen_at.unwrap_or(0),
    });
    match accounts.get_mut(&key) {
        Some(existing) => {
            let existing_fresh = existing.last_fresh_at;
            if candidate.last_fresh_at > existing_fresh {
                candidate.plan_type = candidate.plan_type.or_else(|| existing.plan_type.clone());
                candidate.hidden |= existing.hidden;
                candidate.dismissed |= existing.dismissed;
                let active = existing.lifecycle == AccountLifecycle::Active
                    || candidate.lifecycle == AccountLifecycle::Active;
                *existing = candidate;
                if active {
                    existing.lifecycle = AccountLifecycle::Active;
                }
            } else {
                if existing.plan_type.is_none() {
                    existing.plan_type = candidate.plan_type;
                }
                if candidate.lifecycle == AccountLifecycle::Active {
                    existing.lifecycle = AccountLifecycle::Active;
                }
                existing.hidden |= candidate.hidden;
                existing.dismissed |= candidate.dismissed;
            }
        }
        None => {
            accounts.insert(key, candidate);
        }
    }
    if let Some(active_lane) = active_lane
        && !lanes.iter().any(|current| current.lane == active_lane.lane)
    {
        lanes.push(active_lane);
    }
}

fn read_archives(data_dir: &Path) -> Vec<ProviderQuota> {
    let mut paths = Vec::<PathBuf>::new();
    for provider in ["antigravity", "openai", "kimi"] {
        if let Ok(entries) = fs::read_dir(data_dir.join("quota-accounts").join(provider)) {
            paths.extend(
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.extension().is_some_and(|ext| ext == "json")),
            );
        }
    }
    paths.sort();
    paths
        .iter()
        .filter_map(|path| read_snapshot(path))
        .collect()
}

#[expect(
    clippy::too_many_lines,
    reason = "Reads all six legacy formats in one deterministic migration"
)]
fn read_legacy(data_dir: &Path) -> LegacyImport {
    let app = crate::app_settings::AppSettings::load_from_dir(data_dir).unwrap_or_default();
    let mut accounts = BTreeMap::new();
    let mut lanes = Vec::new();
    for (filename, provider) in [("codex-quota.json", "openai"), ("kimi-quota.json", "kimi")] {
        if let Some(quota) = read_snapshot(&data_dir.join(filename))
            && quota.provider == provider
        {
            let lane_id = if quota.source.as_deref() == Some("wham") {
                "codex-wham"
            } else if quota.source.as_deref() == Some("rollout") {
                "codex-rollout"
            } else {
                "kimi-api-key"
            };
            add_account(
                &mut accounts,
                &mut lanes,
                &quota,
                Some(lane_id.to_owned()),
                AccountLifecycle::Active,
            );
        }
    }
    for path in antigravity::hub_cache_paths(data_dir) {
        let Some(quota) = read_snapshot(&path) else {
            continue;
        };
        if quota.provider != "antigravity" || !antigravity::trusted_cache(quota.source.as_deref()) {
            continue;
        }
        let primary = path
            .file_name()
            .is_some_and(|name| name == "antigravity-quota.json");
        let cli = quota.source.as_deref() == Some("cli-hub-rpc");
        let lane_id = if cli {
            format!("cli-hub:legacy:{}", quota.account_key)
        } else {
            "ide-hub".to_owned()
        };
        add_account(
            &mut accounts,
            &mut lanes,
            &quota,
            (primary || cli).then_some(lane_id),
            if primary || cli {
                AccountLifecycle::Active
            } else {
                AccountLifecycle::Cached
            },
        );
    }
    if app.enable_agy_cli_quota
        && let Some(quota) = read_snapshot(&data_dir.join(antigravity::AGY_CLI_CACHE_FILE))
    {
        add_account(
            &mut accounts,
            &mut lanes,
            &quota,
            Some("agy-cli".to_owned()),
            AccountLifecycle::Active,
        );
    }
    for key in app.kimi_quota_accounts.keys() {
        let account_key = format!("kimi:{key}");
        let path = super::named_kimi_cache_path(data_dir, &account_key);
        if let Some(quota) = read_snapshot(&path) {
            add_account(
                &mut accounts,
                &mut lanes,
                &quota,
                Some(format!("kimi-named:{account_key}")),
                AccountLifecycle::Active,
            );
        }
    }
    for quota in read_archives(data_dir) {
        add_account(
            &mut accounts,
            &mut lanes,
            &quota,
            None,
            AccountLifecycle::Cached,
        );
    }

    for account in accounts.values_mut() {
        let card = format!("{}::{}", account.provider, account.canonical_key);
        account.hidden = app.hidden_quota_cards.contains(&card);
        account.dismissed = app.hidden_historical_quota_cards.contains(&card);
    }

    let verified: BTreeSet<(String, String)> = accounts
        .values()
        .filter_map(|account| {
            AccountIdentity::decode(&account.provider, &account.canonical_key, None)
                .ok()
                .filter(AccountIdentity::is_verified)
                .map(|_| ("local".to_owned(), account.provider.clone()))
        })
        .collect();
    let plans: BTreeMap<(String, String), String> = accounts
        .values()
        .filter_map(|account| {
            account.plan_type.as_ref().map(|plan| {
                (
                    (account.provider.clone(), account.canonical_key.clone()),
                    plan.clone(),
                )
            })
        })
        .collect();
    let mut samples = Vec::new();
    let mut quarantine = Vec::new();
    let path = data_dir.join("quota-estimator").join("samples.jsonl");
    if let Ok(file) = fs::File::open(path) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(sample) = serde_json::from_str::<QuotaSample>(&line) else {
                continue;
            };
            let device = sample.device.as_deref().unwrap_or("local");
            let identity = AccountIdentity::decode(
                &sample.provider,
                &sample.account_key,
                sample.capture_source.as_deref(),
            );
            let anonymous = identity
                .as_ref()
                .is_ok_and(AccountIdentity::is_legacy_default);
            let polluted = anonymous
                && (sample.capture_source.is_some()
                    || verified.contains(&(device.to_owned(), sample.provider.clone())));
            let invalid_source = ingest_account(
                device,
                &sample.provider,
                &sample.account_key,
                sample.capture_source.as_deref(),
            )
            .is_err();
            let mut record = super::store::sample_to_record(&sample);
            record.plan_type = plans
                .get(&(sample.provider.clone(), sample.account_key.clone()))
                .cloned();
            if polluted || invalid_source {
                quarantine.push(QuarantineRecord {
                    sample: record,
                    reason: if polluted {
                        "anonymous_or_switched_default".to_owned()
                    } else {
                        "verified_identity_required".to_owned()
                    },
                });
            } else {
                samples.push(record);
            }
        }
    }
    LegacyImport {
        accounts: accounts.into_values().collect(),
        lanes,
        samples,
        aliases: Vec::new(),
        quarantine,
    }
}

fn import_settings(store: &QuotaStore, data_dir: &Path) -> Result<()> {
    let estimator = data_dir.join("quota-estimator");
    if let Ok(raw) = fs::read_to_string(estimator.join("calibration.json")) {
        if serde_json::from_str::<Value>(&raw).is_ok() {
            store.set_setting("calibrations", &raw)?;
        }
    }
    if let Ok(raw) = fs::read_to_string(data_dir.join(antigravity::AGY_CLI_CACHE_FILE)) {
        if serde_json::from_str::<Value>(&raw).is_ok() {
            store.set_setting("agy-cli-snapshot", &raw)?;
        }
    }
    let mut history = Vec::new();
    if let Ok(file) = fs::File::open(estimator.join("history.jsonl")) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                history.push(value);
            }
        }
    }
    store.set_setting("history", &serde_json::to_string(&history)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::{QuotaWindow, ResetCredits};

    fn quota(provider: &str, key: &str, plan: Option<&str>) -> ProviderQuota {
        ProviderQuota {
            provider: provider.to_owned(),
            tool: if provider == "openai" {
                "codex"
            } else {
                "antigravity"
            }
            .to_owned(),
            label: key.to_owned(),
            available: true,
            reason: None,
            source: Some(
                if provider == "openai" {
                    "wham"
                } else {
                    "hub-rpc"
                }
                .to_owned(),
            ),
            plan_type: plan.map(str::to_owned),
            credits_balance: None,
            reset_credits: None::<ResetCredits>,
            account_key: key.to_owned(),
            fetched_at: Some("2026-12-16T08:00:00Z".to_owned()),
            windows: vec![QuotaWindow {
                kind: "session".to_owned(),
                label: "Gemini".to_owned(),
                used_percent: 12.0,
                resets_at: None,
            }],
            device: "local".to_owned(),
            device_label: "本机".to_owned(),
            account_state: None,
        }
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "End-to-end fixture covers every legacy file and idempotence assertion"
    )]
    fn legacy_files_import_once_without_modifying_sources_or_new_state() -> Result<()> {
        let data = tempfile::tempdir()?;
        let dir = data.path();
        let pro = "antigravity:1111222233334444";
        let ultra = "antigravity:5555666677778888";
        crate::app_settings::AppSettings::update_in_dir(dir, |app| {
            app.hidden_quota_cards = vec![format!("antigravity::{pro}")];
            app.hidden_historical_quota_cards = vec![format!("antigravity::{ultra}")];
            Ok(())
        })?;
        let mut current = quota("antigravity", pro, None);
        current.fetched_at = Some("2026-12-16T09:00:00Z".to_owned());
        fs::write(
            dir.join("antigravity-quota.json"),
            serde_json::to_vec(&current)?,
        )?;
        fs::write(
            dir.join("antigravity-quota-5555666677778888.json"),
            serde_json::to_vec(&quota("antigravity", ultra, Some("Google AI Ultra 5x")))?,
        )?;
        fs::write(
            dir.join("codex-quota.json"),
            serde_json::to_vec(&quota("openai", "openai:aaaa1111aaaa1111", Some("Plus")))?,
        )?;
        let archive = dir.join("quota-accounts/antigravity");
        fs::create_dir_all(&archive)?;
        let mut archived = quota("antigravity", pro, Some("Google AI Pro · Trial"));
        archived.fetched_at = Some("2026-12-15T08:00:00Z".to_owned());
        fs::write(
            archive.join("1111222233334444.json"),
            serde_json::to_vec(&archived)?,
        )?;
        let estimator = dir.join("quota-estimator");
        fs::create_dir_all(&estimator)?;
        let sample = QuotaSample {
            provider: "antigravity".to_owned(),
            account_key: pro.to_owned(),
            window: "session".to_owned(),
            sampled_at: "2026-12-16T08:30:00Z".to_owned(),
            used_percent: 10.0,
            resets_at: None,
            source: "auto".to_owned(),
            device: Some("local".to_owned()),
            capture_source: Some("hub-rpc".to_owned()),
            identity_kind: Some("verified-account".to_owned()),
        };
        let polluted = QuotaSample {
            account_key: "antigravity:default".to_owned(),
            identity_kind: Some("device-fallback".to_owned()),
            used_percent: 90.0,
            ..sample.clone()
        };
        fs::write(
            estimator.join("samples.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::to_string(&sample)?,
                serde_json::to_string(&polluted)?
            ),
        )?;
        fs::write(estimator.join("calibration.json"), "[]")?;
        fs::write(estimator.join("history.jsonl"), "{\"id\":\"legacy\"}\n")?;

        let files = [
            dir.join("antigravity-quota.json"),
            dir.join("antigravity-quota-5555666677778888.json"),
            dir.join("codex-quota.json"),
            archive.join("1111222233334444.json"),
            estimator.join("samples.jsonl"),
            estimator.join("calibration.json"),
            estimator.join("history.jsonl"),
        ];
        let before: Vec<Vec<u8>> = files.iter().map(fs::read).collect::<Result<_, _>>()?;
        let store = QuotaStore::open(dir)?;
        assert!(migrate(&store, dir)?);
        let accounts = store.query_accounts()?;
        let pro_account = accounts
            .iter()
            .find(|account| account.canonical_key == pro)
            .expect("Pro account");
        assert_eq!(pro_account.lifecycle, AccountLifecycle::Active);
        assert_eq!(
            pro_account.plan_type.as_deref(),
            Some("Google AI Pro · Trial")
        );
        assert!(pro_account.hidden);
        let ultra_account = accounts
            .iter()
            .find(|account| account.canonical_key == ultra)
            .expect("Ultra account");
        assert_eq!(ultra_account.lifecycle, AccountLifecycle::Cached);
        assert!(ultra_account.dismissed);
        assert_eq!(store.query_all_samples()?.len(), 1);
        assert_eq!(store.quarantine_count()?, 1);
        assert_eq!(store.get_setting("calibrations")?.as_deref(), Some("[]"));
        assert!(
            store
                .get_setting("history")?
                .is_some_and(|raw| raw.contains("legacy"))
        );

        store.set_setting("calibrations", "[{\"id\":\"new\"}]")?;
        assert!(!migrate(&store, dir)?);
        assert_eq!(store.query_all_samples()?.len(), 1);
        assert_eq!(store.quarantine_count()?, 1);
        assert_eq!(
            store.get_setting("calibrations")?.as_deref(),
            Some("[{\"id\":\"new\"}]")
        );
        for (path, original) in files.iter().zip(before) {
            assert_eq!(fs::read(path)?, original, "legacy file changed: {path:?}");
        }
        Ok(())
    }
}
