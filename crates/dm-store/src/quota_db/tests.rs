use anyhow::Result;
use tempfile::TempDir;

use super::*;

fn open_store() -> Result<(TempDir, QuotaStore)> {
    let directory = TempDir::new()?;
    let store = QuotaStore::open(directory.path())?;
    Ok((directory, store))
}

fn lane(id: &str) -> LaneId {
    LaneId {
        provider: "kimi".to_owned(),
        device_id: "local".to_owned(),
        lane_id: id.to_owned(),
    }
}

fn account(key: &str, lifecycle: AccountLifecycle) -> AccountRecord {
    AccountRecord {
        provider: "kimi".to_owned(),
        canonical_key: key.to_owned(),
        identity_kind: "verified-account".to_owned(),
        origin: "local".to_owned(),
        display_label: key.to_owned(),
        plan_type: Some("pro".to_owned()),
        lifecycle,
        probe_health: if lifecycle == AccountLifecycle::Active {
            ProbeHealth::Fresh
        } else {
            ProbeHealth::Stale
        },
        unavailable_reason: None,
        unavailable_message: None,
        last_fresh_at: Some(100),
        last_seen_at: Some(100),
        snapshot_json: Some(format!("{{\"account\":\"{key}\"}}")),
        hidden: false,
        dismissed: false,
    }
}

fn fresh(at_ms: i64, snapshot: &str) -> FreshProbe {
    FreshProbe {
        fresh_at_ms: at_ms,
        snapshot_json: Some(snapshot.to_owned()),
        samples: vec![ProbeSample {
            window_key: "weekly".to_owned(),
            used_percent: 25.0,
            resets_at: Some("2030-01-01T00:00:00Z".to_owned()),
            capture_source: Some("oauth".to_owned()),
            sampled_at_ms: at_ms,
            source: "auto".to_owned(),
        }],
    }
}

fn valid(
    lane: LaneId,
    key: &str,
    plan: Option<&str>,
    observed_at_ms: i64,
    fresh: Option<FreshProbe>,
) -> ProbeUpdate {
    ProbeUpdate::Valid(ValidProbe {
        lane,
        canonical_key: key.to_owned(),
        identity_kind: "verified-account".to_owned(),
        origin: "local".to_owned(),
        display_label: key.to_owned(),
        plan_type: plan.map(str::to_owned),
        observed_at_ms,
        fresh,
    })
}

fn sample(key: &str, at_ms: i64) -> SampleRecord {
    SampleRecord {
        provider: "kimi".to_owned(),
        canonical_key: key.to_owned(),
        device_id: Some("local".to_owned()),
        window_key: "weekly".to_owned(),
        used_percent: 40.0,
        resets_at: None,
        plan_type: Some("pro".to_owned()),
        capture_source: Some("legacy".to_owned()),
        sampled_at_ms: at_ms,
        source: "auto".to_owned(),
        identity_kind: Some("verified-account".to_owned()),
    }
}

fn stored_account(store: &QuotaStore, key: &str) -> Result<AccountRecord> {
    let account = store.query_account("kimi", key)?;
    assert!(account.is_some(), "missing account {key}");
    Ok(account.expect("presence checked above"))
}

#[test]
fn probe_switches_are_atomic_and_other_lanes_keep_accounts_active() -> Result<()> {
    let (_directory, store) = open_store()?;
    let main = lane("main");
    let secondary = lane("secondary");

    store.apply_probe(valid(
        main.clone(),
        "kimi:a",
        Some("pro"),
        100,
        Some(fresh(100, "a")),
    ))?;
    store.apply_probe(valid(secondary.clone(), "kimi:a", None, 110, None))?;
    store.apply_probe(valid(
        main.clone(),
        "kimi:b",
        None,
        200,
        Some(fresh(200, "b")),
    ))?;

    assert_eq!(
        stored_account(&store, "kimi:a")?.lifecycle,
        AccountLifecycle::Active
    );
    assert_eq!(
        stored_account(&store, "kimi:b")?.lifecycle,
        AccountLifecycle::Active
    );

    store.apply_probe(valid(secondary, "kimi:c", None, 300, Some(fresh(300, "c"))))?;
    assert_eq!(
        stored_account(&store, "kimi:a")?.lifecycle,
        AccountLifecycle::Switched
    );
    assert_eq!(
        stored_account(&store, "kimi:b")?.lifecycle,
        AccountLifecycle::Active
    );
    assert_eq!(
        stored_account(&store, "kimi:c")?.lifecycle,
        AccountLifecycle::Active
    );

    let transitions = store.query_transitions()?;
    assert_eq!(transitions.len(), 2);
    assert!(
        transitions
            .iter()
            .all(|row| row.kind == TransitionKind::Switch)
    );
    assert_eq!(transitions[0].from_key.as_deref(), Some("kimi:a"));
    assert_eq!(transitions[0].to_key.as_deref(), Some("kimi:b"));
    assert_eq!(store.query_all_samples()?.len(), 3);
    Ok(())
}

#[test]
fn unavailable_keeps_active_identity_and_writes_no_samples() -> Result<()> {
    let (_directory, store) = open_store()?;
    let main = lane("main");
    store.apply_probe(valid(
        main.clone(),
        "kimi:a",
        Some("pro"),
        100,
        Some(fresh(100, "original")),
    ))?;
    store.apply_probe(ProbeUpdate::Unavailable(UnavailableProbe {
        lane: main,
        reason: UnavailableReason::Timeout,
        message: Some("request timed out".to_owned()),
        observed_at_ms: 200,
    }))?;

    let account = stored_account(&store, "kimi:a")?;
    assert_eq!(account.lifecycle, AccountLifecycle::Active);
    assert_eq!(account.probe_health, ProbeHealth::Stale);
    assert_eq!(account.unavailable_reason, Some(UnavailableReason::Timeout));
    assert_eq!(
        account.unavailable_message.as_deref(),
        Some("request timed out")
    );
    assert_eq!(account.last_fresh_at, Some(100));
    assert_eq!(account.snapshot_json.as_deref(), Some("original"));
    assert_eq!(store.query_all_samples()?.len(), 1);

    let lanes = store.query_lanes()?;
    assert_eq!(lanes.len(), 1);
    assert_eq!(lanes[0].canonical_key.as_deref(), Some("kimi:a"));
    assert_eq!(lanes[0].last_error_reason.as_deref(), Some("timeout"));
    Ok(())
}

#[test]
fn valid_probes_merge_plans_and_gate_fresh_snapshot_fields() -> Result<()> {
    let (_directory, store) = open_store()?;
    let main = lane("main");
    store.apply_probe(valid(
        main.clone(),
        "kimi:a",
        Some("pro"),
        100,
        Some(fresh(100, "first")),
    ))?;
    store.apply_probe(valid(main.clone(), "kimi:a", None, 200, None))?;

    let account = stored_account(&store, "kimi:a")?;
    assert_eq!(account.plan_type.as_deref(), Some("pro"));
    assert_eq!(account.last_seen_at, Some(200));
    assert_eq!(account.last_fresh_at, Some(100));
    assert_eq!(account.snapshot_json.as_deref(), Some("first"));

    store.apply_probe(valid(main.clone(), "kimi:a", Some("ultra"), 300, None))?;
    assert_eq!(
        stored_account(&store, "kimi:a")?.plan_type.as_deref(),
        Some("ultra")
    );

    store.apply_probe(valid(main, "kimi:a", None, 400, Some(fresh(400, "second"))))?;
    let account = stored_account(&store, "kimi:a")?;
    assert_eq!(account.plan_type.as_deref(), Some("ultra"));
    assert_eq!(account.last_fresh_at, Some(400));
    assert_eq!(account.snapshot_json.as_deref(), Some("second"));
    let samples = store.query_all_samples()?;
    assert_eq!(samples.len(), 2);
    assert_eq!(samples[1].plan_type.as_deref(), Some("ultra"));
    Ok(())
}

#[test]
fn signed_out_only_final_lane_changes_account_lifecycle() -> Result<()> {
    let (_directory, store) = open_store()?;
    let main = lane("main");
    let secondary = lane("secondary");
    store.apply_probe(valid(main.clone(), "kimi:a", None, 100, None))?;
    store.apply_probe(valid(secondary.clone(), "kimi:a", None, 100, None))?;

    store.apply_probe(ProbeUpdate::SignedOut(SignedOutProbe {
        lane: main,
        observed_at_ms: 200,
    }))?;
    assert_eq!(
        stored_account(&store, "kimi:a")?.lifecycle,
        AccountLifecycle::Active
    );
    store.apply_probe(ProbeUpdate::SignedOut(SignedOutProbe {
        lane: secondary,
        observed_at_ms: 300,
    }))?;
    assert_eq!(
        stored_account(&store, "kimi:a")?.lifecycle,
        AccountLifecycle::SignedOut
    );
    assert!(
        store
            .query_lanes()?
            .iter()
            .all(|lane| lane.canonical_key.is_none())
    );
    assert_eq!(store.query_transitions()?.len(), 2);
    Ok(())
}

#[test]
fn legacy_import_is_idempotent_and_quarantine_stays_separate() -> Result<()> {
    let directory = TempDir::new()?;
    let store = QuotaStore::open(directory.path())?;
    let active = account("kimi:active", AccountLifecycle::Active);
    let cached = account("kimi:cached", AccountLifecycle::Cached);
    let normal_sample = sample("kimi:active", 100);
    let quarantined = QuarantineRecord {
        sample: sample("kimi:cached", 200),
        reason: "ambiguous legacy identity".to_owned(),
    };
    let batch = LegacyImport {
        accounts: vec![active, cached],
        lanes: vec![LaneRecord {
            lane: lane("main"),
            canonical_key: Some("kimi:active".to_owned()),
            last_error_reason: None,
            last_error_message: None,
            updated_at_ms: 100,
        }],
        samples: vec![normal_sample.clone(), normal_sample],
        aliases: vec![AliasRecord {
            provider: "kimi".to_owned(),
            alias_key: "default".to_owned(),
            canonical_key: "kimi:active".to_owned(),
        }],
        quarantine: vec![quarantined.clone(), quarantined],
    };

    assert!(store.import_legacy_once(&batch)?);
    assert!(!store.import_legacy_once(&batch)?);
    drop(store);
    let store = QuotaStore::open(directory.path())?;
    assert!(!store.import_legacy_once(&batch)?);

    assert_eq!(
        stored_account(&store, "kimi:active")?.lifecycle,
        AccountLifecycle::Active
    );
    assert_eq!(
        stored_account(&store, "kimi:cached")?.lifecycle,
        AccountLifecycle::Cached
    );
    assert_eq!(store.query_lanes()?.len(), 1);
    assert_eq!(store.query_all_samples()?.len(), 1);
    assert_eq!(store.quarantine_count()?, 1);
    assert_eq!(
        store.query_quarantine()?[0].reason,
        "ambiguous legacy identity"
    );
    Ok(())
}

#[test]
fn hidden_and_dismissed_survive_reopen_and_history_keeps_samples() -> Result<()> {
    let directory = TempDir::new()?;
    let store = QuotaStore::open(directory.path())?;
    let main = lane("main");
    store.apply_probe(valid(
        main.clone(),
        "kimi:a",
        None,
        100,
        Some(fresh(100, "snapshot")),
    ))?;
    assert!(store.set_hidden("kimi", "kimi:a", true)?);
    assert!(store.set_dismissed("kimi", "kimi:a", true)?);
    drop(store);

    let store = QuotaStore::open(directory.path())?;
    let account = stored_account(&store, "kimi:a")?;
    assert!(account.hidden);
    assert!(account.dismissed);
    assert!(!store.remove_historical_account("kimi", "kimi:a")?);

    store.apply_probe(ProbeUpdate::SignedOut(SignedOutProbe {
        lane: main,
        observed_at_ms: 200,
    }))?;
    assert!(store.remove_historical_account("kimi", "kimi:a")?);
    assert!(store.query_account("kimi", "kimi:a")?.is_none());
    assert_eq!(store.query_all_samples()?.len(), 1);
    assert_eq!(store.query_transitions()?.len(), 1);
    Ok(())
}

#[test]
fn snapshot_upsert_and_sample_batches_preserve_current_state() -> Result<()> {
    let (_directory, store) = open_store()?;
    let mut archived = account("kimi:a", AccountLifecycle::Cached);
    archived.plan_type = Some("pro".to_owned());
    store.upsert_account_snapshot(&archived, None)?;
    assert!(store.set_hidden("kimi", "kimi:a", true)?);

    let observations = vec![sample("kimi:a", 100), sample("kimi:a", 100)];
    assert_eq!(store.append_samples(&observations)?, 1);
    assert_eq!(store.append_samples(&observations)?, 0);

    let mut current = archived.clone();
    current.lifecycle = AccountLifecycle::Active;
    current.probe_health = ProbeHealth::Fresh;
    current.plan_type = None;
    current.last_seen_at = Some(300);
    store.upsert_account_snapshot(&current, Some(&lane("main")))?;
    let account = stored_account(&store, "kimi:a")?;
    assert_eq!(account.lifecycle, AccountLifecycle::Active);
    assert_eq!(account.plan_type.as_deref(), Some("pro"));
    assert!(account.hidden);
    assert_eq!(store.query_all_samples()?.len(), 1);

    archived.last_seen_at = Some(400);
    store.upsert_account_snapshot(&archived, None)?;
    assert_eq!(
        stored_account(&store, "kimi:a")?.lifecycle,
        AccountLifecycle::Active
    );
    Ok(())
}

#[test]
fn sampler_reads_only_the_latest_local_window_and_tracks_late_writes() -> Result<()> {
    let (_directory, store) = open_store()?;
    let mut legacy = sample("kimi:a", 200);
    legacy.device_id = None;
    let mut remote = sample("kimi:a", 300);
    remote.device_id = Some("wsl".into());
    let mut other = sample("kimi:a", 400);
    other.window_key = "session".into();
    store.append_samples(&[sample("kimi:a", 100), legacy, remote, other])?;
    let last = store.latest_local_sample("kimi", "kimi:a", "weekly", 0)?;
    assert_eq!(last.expect("local legacy").sampled_at_ms, 200);
    assert!(
        store
            .latest_local_sample("kimi", "kimi:a", "weekly", 201)?
            .is_none()
    );
    let (revision, first) = store.sample_span(100)?;
    assert_eq!(first, Some(100));
    assert_eq!(store.sample_span(101)?, (revision, Some(200)));
    store.append_samples(&[sample("kimi:a", 150)])?;
    let (next, first) = store.sample_span(101)?;
    assert!(next > revision);
    assert_eq!(first, Some(150));
    Ok(())
}

#[test]
fn range_queries_and_settings_round_trip() -> Result<()> {
    let (_directory, store) = open_store()?;
    store.append_samples(&[sample("kimi:a", 100), sample("kimi:a", 200)])?;
    let ranged = store.query_samples_in_range(100, 200)?;
    assert_eq!(ranged.len(), 1);
    assert_eq!(ranged[0].sampled_at_ms, 100);

    store.set_setting("snapshot", "{\"version\":1}")?;
    assert_eq!(
        store.get_setting("snapshot")?.as_deref(),
        Some("{\"version\":1}")
    );
    assert_eq!(store.get_setting("missing")?, None);
    Ok(())
}

#[test]
fn alias_value_change_bumps_revision_and_newer_schema_version_is_rejected() -> Result<()> {
    let (directory, store) = open_store()?;
    let target_a = account("kimi:a", AccountLifecycle::Active);
    let target_b = account("kimi:b", AccountLifecycle::Active);
    store.upsert_account_snapshot(&target_a, None)?;
    store.upsert_account_snapshot(&target_b, None)?;

    let (rev0, _) = store.sample_span(0)?;
    store.upsert_alias("kimi", "kimi:old", "kimi:a")?;
    let (rev1, _) = store.sample_span(0)?;
    assert!(rev1 > rev0);

    // Repeating the same alias mapping must not bump the revision unnecessarily.
    store.upsert_alias("kimi", "kimi:old", "kimi:a")?;
    assert_eq!(store.sample_span(0)?.0, rev1);

    // Changing the alias target without changing row count MUST bump the revision.
    store.upsert_alias("kimi", "kimi:old", "kimi:b")?;
    let (rev2, _) = store.sample_span(0)?;
    assert!(rev2 > rev1);

    drop(store);

    // Reopening a database created by a newer schema version must fail instead of downgrading.
    let db_path = directory.path().join(DATABASE_FILENAME);
    let conn = Connection::open(&db_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "user_version", 99_u32)?;
    drop(conn);

    assert!(QuotaStore::open(directory.path()).is_err());
    let conn = Connection::open(&db_path)?;
    let still_version: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    assert_eq!(still_version, 99);
    Ok(())
}

#[test]
fn observations_skip_unchanged_writes_and_suppress_on_historical_delete() -> Result<()> {
    let (_directory, store) = open_store()?;
    let hist = account("kimi:old", AccountLifecycle::Switched);
    store.upsert_account_snapshot(&hist, None)?;

    let ok_obs = ObservationRecord {
        provider: "kimi".into(),
        device_id: "local".into(),
        source_id: "omp-history".into(),
        source_instance_id: "default".into(),
        current_account_key: Some("kimi:old".into()),
        last_success_json: Some("{\"ok\":true}".into()),
        last_success_at_ms: Some(1_000),
        last_attempt_status: ObservationStatus::Ok,
        last_attempt_error: None,
        last_attempt_at_ms: 1_000,
        content_hash: Some("hash-1".into()),
        suppressed: false,
    };
    assert!(store.upsert_observation(&ok_obs)?);
    // Identical content/status skips the SQLite write completely.
    assert!(!store.upsert_observation(&ok_obs)?);

    // An unavailable attempt preserves the last success snapshot while updating status/error.
    let fail_obs = ObservationRecord {
        last_success_json: None,
        last_success_at_ms: None,
        last_attempt_status: ObservationStatus::Unavailable,
        last_attempt_error: Some("timeout".into()),
        last_attempt_at_ms: 2_000,
        ..ok_obs.clone()
    };
    assert!(store.upsert_observation(&fail_obs)?);
    let rows = store.query_observations()?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].last_success_json.as_deref(), Some("{\"ok\":true}"));
    assert_eq!(rows[0].last_attempt_error.as_deref(), Some("timeout"));

    // Deleting the historical account marks matching observations suppressed to stop resurrection.
    assert!(store.remove_historical_account("kimi", "kimi:old")?);
    let rows = store.query_observations()?;
    assert!(rows[0].suppressed);

    // Repeating the same unavailable observation with a distinct hash must neither loop-write
    // nor clear the `suppressed` flag for the deleted historical account.
    let repeat_fail = ObservationRecord {
        content_hash: Some("hash-2".into()),
        suppressed: false,
        ..fail_obs.clone()
    };
    assert!(store.upsert_observation(&repeat_fail)?);
    assert!(!store.upsert_observation(&repeat_fail)?);
    let rows = store.query_observations()?;
    assert!(rows[0].suppressed);

    // A different account arriving on the same lane clears suppression.
    let new_account = ObservationRecord {
        current_account_key: Some("kimi:new".into()),
        last_attempt_status: ObservationStatus::Ok,
        last_attempt_error: None,
        content_hash: Some("hash-3".into()),
        suppressed: false,
        ..ok_obs
    };
    assert!(store.upsert_observation(&new_account)?);
    let rows = store.query_observations()?;
    assert!(!rows[0].suppressed);
    Ok(())
}

#[test]
fn v1_database_migrates_to_v2_without_guessing_unknown_lane_origins() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join(DATABASE_FILENAME);
    let conn = Connection::open(&db_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch(SCHEMA)?;
    conn.execute(
        "INSERT INTO quota_accounts (
            provider, canonical_key, identity_kind, origin, display_label,
            lifecycle, probe_health, last_fresh_at, last_seen_at, snapshot_json, hidden, dismissed
         ) VALUES ('openai', 'openai:1111222233334444', 'verified-account', 'custom-legacy', 'Codex',
                   'active', 'fresh', 1000, 1000, '{\"available\":true}', 0, 0)",
        [],
    )?;
    conn.execute(
        "INSERT INTO quota_lanes (
            provider, device_id, lane_id, canonical_key, updated_at_ms
         ) VALUES ('openai', 'local', 'custom-legacy', 'openai:1111222233334444', 1000)",
        [],
    )?;
    conn.pragma_update(None, "user_version", 1_u32)?;
    drop(conn);

    let store = QuotaStore::open(dir.path())?;
    let obs = store.query_observations()?;
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].source_id, "legacy-unknown");
    assert_eq!(obs[0].source_instance_id, "custom-legacy");
    assert_eq!(
        obs[0].current_account_key.as_deref(),
        Some("openai:1111222233334444")
    );
    assert_eq!(obs[0].last_attempt_status, ObservationStatus::Ok);
    drop(store);

    let conn = Connection::open(&db_path)?;
    let ver: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    assert_eq!(ver, 2);
    Ok(())
}
