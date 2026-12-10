use std::collections::BTreeMap;

use anyhow::Result;
use dm_core::{CheckpointUpdate, PriceSettings, Record, RecordMetadata, Tokens, Tool};

use super::{APPLICATION_ID, Filter, MIGRATIONS, SCHEMA_V1, Writer};
use rusqlite::Connection;

fn request(time: i64, input_other: i64) -> Record {
    Record {
        tool: Tool::Codex,
        time,
        day: "2026-12-01".into(),
        model: "gpt-5.6".into(),
        model_display: "gpt-5.6".into(),
        model_resolved: "gpt-5.6".into(),
        workspace_key: "/project".into(),
        workspace_name: "project".into(),
        session: None,
        native_id: None,
        tokens: Tokens {
            input_other,
            output: 20,
            ..Tokens::default()
        },
        cache_creation_short: None,
        cache_creation_long: None,
        requests: 1,
        metadata: RecordMetadata::default(),
        rate_key: None,
    }
}

fn checkpoint() -> CheckpointUpdate {
    CheckpointUpdate {
        identity: b"source-v1".to_vec(),
        reset: true,
        changed: BTreeMap::from([(b"one.jsonl".to_vec(), b"first parse".to_vec())]),
        removed: Vec::new(),
    }
}

#[test]
fn upgrading_a_v1_database_preserves_rows_and_registers_the_cache_schema() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("usage.sqlite3");
    let connection = Connection::open(&path)?;
    connection.execute_batch(SCHEMA_V1)?;
    connection.pragma_update(None, "application_id", APPLICATION_ID)?;
    connection.pragma_update(None, "user_version", 1)?;
    connection.execute(
        "INSERT INTO usage_records (tool, time, day, workspace_key, i, o, cr, cc, req)
         VALUES ('codex', 42, '2026-12-01', '/project', 16, 4, 0, 0, 1)",
        [],
    )?;
    drop(connection);

    let (writer, reader) = Writer::open(temp.path())?;
    let version: usize = writer
        .connection
        .pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(version, MIGRATIONS.len());
    assert!(writer.checkpoint(Tool::Codex)?.is_none());
    let records = reader.records(&Filter::default(), 10, 0, &PriceSettings::default())?;
    assert_eq!(records.total, 1);
    assert_eq!(records.rows[0].total_tokens, 20);
    Ok(())
}

#[test]
fn failed_cache_write_rolls_back_the_usage_replacement() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let original = checkpoint();
    writer.replace(Tool::Codex, &[request(1, 100)], &[], &original)?;
    writer.connection.execute_batch(
        "CREATE TRIGGER fail_checkpoint BEFORE INSERT ON scan_files
         BEGIN SELECT RAISE(ABORT, 'injected cache write failure'); END;",
    )?;
    let delta = CheckpointUpdate {
        reset: false,
        changed: BTreeMap::from([(b"two.jsonl".to_vec(), b"new parse".to_vec())]),
        removed: vec![b"one.jsonl".to_vec()],
        identity: original.identity.clone(),
    };
    assert!(
        writer
            .replace(Tool::Codex, &[request(2, 200)], &[], &delta)
            .is_err()
    );
    let saved = writer.checkpoint(Tool::Codex)?.expect("original cache");
    assert_eq!(saved.files, original.changed);
    let settings = PriceSettings::default();
    assert_eq!(
        reader
            .usage(&Filter::default(), &settings)?
            .totals
            .total_tokens,
        120
    );

    writer
        .connection
        .execute_batch("DROP TRIGGER fail_checkpoint;")?;
    writer.replace(Tool::Codex, &[request(2, 200)], &[], &delta)?;
    assert_eq!(
        writer
            .checkpoint(Tool::Codex)?
            .expect("committed cache")
            .files,
        delta.changed
    );
    assert_eq!(
        reader
            .usage(&Filter::default(), &settings)?
            .totals
            .total_tokens,
        220
    );
    Ok(())
}

#[test]
fn aggregation_prices_standard_and_long_requests_separately() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let records = [
        request(1, 150_000),
        request(2, 150_000),
        request(3, 300_000),
    ];
    writer.replace(Tool::Codex, &records, &[], &checkpoint())?;
    let settings = PriceSettings::default();
    let rates: Vec<String> = writer
        .connection
        .prepare("SELECT rate_key FROM usage_records ORDER BY time")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    assert_eq!(rates, ["std", "std", "long"]);
    let usage = reader.usage(&Filter::default(), &settings)?;
    let detail = reader.records(&Filter::default(), 10, 0, &settings)?;
    let detail_cost: f64 = detail.rows.iter().map(|row| row.quote.cost_cny).sum();
    assert!((usage.totals.cost_cny - detail_cost).abs() < 1e-9);
    assert_eq!(usage.totals.total_tokens, 600_060);
    Ok(())
}

#[test]
fn metadata_round_trips_without_a_stored_price() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut row = request(1, 100);
    row.native_id = Some("request-id".into());
    row.metadata.device = Some("local".into());
    row.metadata.model_provider = Some("provider".into());
    row.metadata.latency_ms = Some(1100);
    row.metadata.first_token_ms = Some(350);
    row.metadata.duration_ms = Some(750);
    row.metadata.ttft_approx = true;
    row.metadata.cost_estimated = true;
    row.metadata.credits = 2.5;
    let cash_row = request(1, 100);
    writer.replace(Tool::Codex, &[cash_row, row.clone()], &[], &checkpoint())?;
    let page = reader.records(&Filter::default(), 10, 0, &PriceSettings::default())?;
    assert_eq!(page.rows[0].record.metadata, row.metadata);
    assert_eq!(page.rows[0].record.native_id, row.native_id);
    assert!(page.rows[0].quote.cost_estimated);
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert!((usage.totals.credits - 2.5).abs() < f64::EPSILON);
    assert!(page.rows[0].quote.cost_cny.abs() < f64::EPSILON);
    assert!(page.rows[1].quote.cost_cny > 0.0);
    assert!((usage.totals.cost_cny - page.rows[1].quote.cost_cny).abs() < 1e-9);
    Ok(())
}
