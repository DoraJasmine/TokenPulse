use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::Result;
use dm_core::{
    CheckpointUpdate, IndexedSession, PriceSettings, Record, RecordMetadata, SessionKey, Tokens,
    Tool, ToolEvent, UsageRow, Workspace,
};

use super::{
    APPLICATION_ID, Filter, MIGRATIONS, Reader, RecordCursor, RecordPage, SCHEMA_V1, Writer,
};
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

fn usage_row(key: &[u8], record: Record) -> UsageRow {
    UsageRow {
        key: key.to_vec(),
        record,
        session_key: None,
    }
}

fn indexed(scope: &[u8], id: &str) -> IndexedSession {
    IndexedSession {
        relation: dm_core::SessionRelation::default(),
        key: SessionKey {
            scope: scope.to_vec(),
            id: id.to_owned(),
        },
        workspace: Workspace::from_path(Some("/fixture/project")),
        title: Some("Explicit title".into()),
        created_at: Some(100),
        updated_at: Some(200),
        archived: false,
    }
}

#[test]
fn quota_projection_preserves_exact_bounds_device_and_request_pricing() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut long = request(200, 400_000);
    long.rate_key = Some("long".into());
    long.metadata.device = Some("wsl".into());
    writer.sync(
        Tool::Codex,
        &[
            usage_row(b"a", request(100, 10)),
            usage_row(b"b", long),
            usage_row(b"c", request(300, 50)),
        ],
        &[],
        &[],
        &checkpoint(),
    )?;
    assert_eq!(reader.usage_span(101, 299)?, Some((200, 200)));
    assert_eq!(reader.usage_span(201, 299)?, None);
    let filter = Filter {
        from: Some(100),
        to: Some(300),
        ..Filter::default()
    };
    let pricing = PriceSettings::default();
    let expected = reader.records(&filter, 10, RecordPage::Offset(0), &pricing)?;
    let mut actual = Vec::new();
    reader.stream_quota_usage(&filter, &pricing, |row, cost| {
        actual.push((row.time, row.metadata.device, row.tokens.total(), cost));
    })?;
    actual.sort_by_key(|row| std::cmp::Reverse(row.0));
    assert_eq!(actual.len(), 2);
    assert_eq!(actual[0].1.as_deref(), Some("wsl"));
    for (row, expected) in actual.iter().zip(expected.rows) {
        assert_eq!(row.0, expected.record.time);
        assert_eq!(row.2, expected.total_tokens);
        assert!((row.3 - expected.quote.cost_cny).abs() < 1e-10);
    }
    Ok(())
}

#[test]
fn local_device_filter_separates_wsl_and_native_rows() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let native = request(100, 10);
    let mut wsl = native.clone();
    wsl.metadata.device = Some("wsl:Ubuntu:fixture".into());
    writer.sync(
        Tool::Codex,
        &[usage_row(b"native", native), usage_row(b"wsl", wsl)],
        &[],
        &[],
        &CheckpointUpdate {
            identity: Vec::new(),
            reset: false,
            changed: BTreeMap::new(),
            removed: Vec::new(),
        },
    )?;
    let all = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(all.totals.total_tokens, 60);
    let filter = Filter {
        local_device: vec!["wsl:Ubuntu:fixture".into()],
        ..Filter::default()
    };
    let only_wsl = reader.usage(&filter, &PriceSettings::default())?;
    assert_eq!(only_wsl.totals.total_tokens, 30);
    let local = reader.usage(
        &Filter {
            local_device: vec!["local".into()],
            ..Filter::default()
        },
        &PriceSettings::default(),
    )?;
    assert_eq!(local.totals.total_tokens, 30);
    Ok(())
}

#[test]
fn exact_session_scope_excludes_missing_identity_and_keeps_empty_sessions() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut sessions = [
        indexed(b"root-a", "same"),
        indexed(b"root-b", "same"),
        indexed(b"root-a", "empty"),
    ];
    let mut first = request(200, 100);
    first.session = Some("same".into());
    let mut rows = [
        usage_row(b"trusted", first.clone()),
        usage_row(b"hint-only", first),
    ];
    rows[0].session_key = Some(Arc::new(sessions[0].key.clone()));
    writer.sync(Tool::Codex, &rows, &[], &sessions, &checkpoint())?;

    let items = reader.sessions(Tool::Codex)?;
    assert_eq!(items.len(), 3);
    for item in items {
        let matched = item.session.key == sessions[0].key;
        assert_eq!(item.requests, i64::from(matched));
        assert_eq!(item.tokens.total(), if matched { 120 } else { 0 });
    }

    sessions[0].archived = true;
    writer.sync(Tool::Codex, &rows, &[], &sessions, &checkpoint())?;
    assert!(
        reader
            .sessions(Tool::Codex)?
            .into_iter()
            .any(|item| item.session.key == sessions[0].key
                && item.session.archived
                && item.requests == 1)
    );
    Ok(())
}

#[test]
fn session_pages_price_exact_scopes_and_sort_tokens_before_pagination() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut sessions = [
        indexed(b"a", "same"),
        indexed(b"b", "same"),
        indexed(b"c", "empty"),
    ];
    sessions[0].updated_at = Some(300);
    sessions[1].created_at = Some(300);
    let mut rows = [
        usage_row(b"first", request(100, 10)),
        usage_row(b"second", request(101, 50)),
        usage_row(b"third", request(102, 100)),
    ];
    rows[0].record.model_display = "minor".into();
    for (row, index) in rows.iter_mut().zip([0, 0, 1]) {
        row.record.session = Some("same".into());
        row.session_key = Some(Arc::new(sessions[index].key.clone()));
    }
    writer.sync(Tool::Codex, &rows, &[], &sessions, &checkpoint())?;
    let pricing = PriceSettings::default();
    let mut filter = super::SessionListFilter {
        limit: 2,
        ..Default::default()
    };
    let page = reader.list_sessions(&filter, &pricing)?;
    assert_eq!(page.total, 3);
    assert_eq!(page.items[0].session.key, sessions[0].key);
    assert_eq!(page.items[0].tokens.total(), 100);
    assert_eq!(page.items[0].requests, 2);
    assert_eq!(page.items[0].primary_model.as_deref(), Some("gpt-5.6"));
    assert_eq!(page.items[1].primary_model, None);
    filter.limit = 1;
    for sort in ["createdAt", "tokens"] {
        filter.sort_by = Some(sort);
        let page = reader.list_sessions(&filter, &pricing)?;
        assert_eq!(page.items[0].session.key, sessions[1].key);
        assert_eq!(page.items[0].tokens.total(), 120);
    }
    filter.offset = 1;
    let page = reader.list_sessions(&filter, &pricing)?;
    assert_eq!(page.items[0].session.key, sessions[0].key);
    Ok(())
}

#[test]
fn mixed_session_pages_price_only_native_usage_and_keep_filtered_facets() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut sessions = [indexed(b"a", "cash"), indexed(b"a", "credit")];
    sessions[0].updated_at = Some(300);
    let mut rows = [
        usage_row(b"cash", request(100, 30)),
        usage_row(b"credit", request(200, 50)),
    ];
    rows[1].record.metadata.credits = 1.0;
    for (row, session) in rows.iter_mut().zip(&sessions) {
        row.session_key = Some(Arc::new(session.key.clone()));
    }
    writer.sync(Tool::Codex, &rows, &[], &sessions, &checkpoint())?;
    writer.sync(
        Tool::Omp,
        &[],
        &[],
        &[indexed(b"b", "other")],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[super::HostSessionLink {
        host_instance_id: "desktop".into(),
        host_session_id: "host".into(),
        agent_id: "agent".into(),
        tool: Tool::Codex,
        acp_session_id: "external".into(),
        parent_host_session_id: None,
        title: None,
        project_path: None,
        origin: None,
        model: Some("host-model".into()),
        created_at: None,
        updated_at: Some(250),
        archived: false,
        takeover_linked: false,
    }])?;
    let settings = PriceSettings::default();
    let mut filter = super::SessionListFilter {
        tool: Some(Tool::Omp),
        tools: &[Tool::Codex, Tool::Codex],
        limit: 1,
        ..Default::default()
    };
    let first = reader.list_sessions(&filter, &settings)?;
    assert_eq!(first.total, 3);
    assert_eq!(first.tool_counts["codex"], 3);
    assert_eq!(first.tool_counts["omp"], 1);
    assert_eq!(first.items[0].tokens.total(), 50);
    assert!(first.items[0].cost_cny > 0.0);
    filter.offset = 1;
    let middle = reader.list_sessions(&filter, &settings)?;
    assert!(middle.items[0].host_only);
    assert_eq!(middle.items[0].primary_model.as_deref(), Some("host-model"));
    filter.offset = 2;
    let last = reader.list_sessions(&filter, &settings)?;
    assert_eq!(last.items[0].session.key.id, "credit");
    assert_eq!(last.items[0].tokens.total(), 70);
    assert_eq!(last.items[0].requests, 1);
    assert!(last.items[0].cost_cny.abs() < f64::EPSILON);
    filter.sort_by = Some("tokens");
    filter.offset = 0;
    let ranked = reader.list_sessions(&filter, &settings)?;
    assert_eq!(ranked.items[0].session.key.id, "credit");
    assert_eq!(ranked.items[0].tokens.total(), 70);
    assert_eq!(ranked.items[0].requests, 1);
    Ok(())
}

#[test]
fn desktop_host_archived_links_participate_in_archive_filter() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    writer.sync(
        Tool::Omp,
        &[],
        &[],
        &[indexed(b"b", "other")],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[super::HostSessionLink {
        host_instance_id: "desktop".into(),
        host_session_id: "host-omp".into(),
        agent_id: "omp".into(),
        tool: Tool::Omp,
        acp_session_id: "other".into(),
        parent_host_session_id: None,
        title: Some("Archived in desktop host".into()),
        project_path: None,
        origin: None,
        model: None,
        created_at: None,
        updated_at: Some(300),
        archived: true,
        takeover_linked: false,
    }])?;
    let settings = PriceSettings::default();
    let archived_page = reader.list_sessions(
        &super::SessionListFilter {
            archived: Some(true),
            limit: 10,
            ..Default::default()
        },
        &settings,
    )?;
    assert_eq!(archived_page.total, 1);
    assert_eq!(archived_page.items[0].session.key.id, "other");
    assert!(archived_page.items[0].session.archived);
    let active_omp = reader.list_sessions(
        &super::SessionListFilter {
            tool: Some(Tool::Omp),
            archived: Some(false),
            limit: 10,
            ..Default::default()
        },
        &settings,
    )?;
    assert_eq!(active_omp.total, 0);
    Ok(())
}

#[test]
fn upgrading_v4_invalidates_only_session_source_checkpoints_without_removing_usage() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = Connection::open(temp.path().join("usage.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    for sql in &MIGRATIONS[..4] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 4)?;
    db.execute_batch(
        "INSERT INTO usage_records (tool,time,day,workspace_key,i,o,cr,cc,req,record_key)
         VALUES ('codex',1,'2026-12-01','/fixture',10,20,0,0,1,x'01');
         INSERT INTO scan_state (tool, identity) VALUES ('codex',x'01'),('zcode',x'01');",
    )?;
    drop(db);
    let (writer, reader) = Writer::open(temp.path())?;
    assert!(writer.checkpoint(Tool::Codex)?.is_none());
    assert!(writer.checkpoint(Tool::Zcode)?.is_some());
    assert_eq!(reader.sessions(Tool::Codex)?, []);
    assert_eq!(
        reader
            .records(
                &Filter::default(),
                10,
                RecordPage::Offset(0),
                &PriceSettings::default(),
            )?
            .rows[0]
            .total_tokens,
        30
    );
    Ok(())
}

fn event(name: &str) -> ToolEvent {
    ToolEvent {
        name: name.into(),
        day: "2026-12-01".into(),
    }
}

fn stored_usage(
    connection: &Connection,
    tool: Tool,
) -> rusqlite::Result<BTreeMap<Vec<u8>, (i64, i64)>> {
    connection
        .prepare("SELECT record_key, id, i FROM usage_records WHERE tool = ?")?
        .query_map([tool.id()], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get(2)?)))
        })?
        .collect()
}

fn stored_events(
    connection: &Connection,
    tool: Tool,
) -> rusqlite::Result<BTreeMap<String, (i64, i64)>> {
    connection
        .prepare(
            "SELECT name, rowid, count FROM event_counts WHERE tool = ? AND day = '2026-12-01'",
        )?
        .query_map([tool.id()], |row| {
            Ok((row.get(0)?, (row.get(1)?, row.get(2)?)))
        })?
        .collect()
}

fn total_changes(connection: &Connection) -> rusqlite::Result<i64> {
    connection.query_row("SELECT total_changes()", [], |row| row.get(0))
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
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.execute_batch(SCHEMA_V1)?;
    connection.pragma_update(None, "application_id", APPLICATION_ID)?;
    connection.pragma_update(None, "user_version", 1)?;
    connection.execute(
        "INSERT INTO usage_records (tool, time, day, workspace_key, i, o, cr, cc, req)
         VALUES ('codex', 42, '2026-12-01', '/project', 16, 4, 0, 0, 1)",
        [],
    )?;
    drop(connection);

    let settings = PriceSettings::default();
    let legacy = Reader::legacy(path)?;
    let records = legacy.records(&Filter::default(), 10, RecordPage::Offset(0), &settings)?;
    assert!(!records.rows[0].record.metadata.latency_approx);

    let (writer, reader) = Writer::open(temp.path())?;
    let version: usize = writer
        .connection
        .pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(version, MIGRATIONS.len());
    assert!(writer.checkpoint(Tool::Codex)?.is_none());
    let records = reader.records(&Filter::default(), 10, RecordPage::Offset(0), &settings)?;
    assert_eq!(records.total, 1);
    assert_eq!(records.rows[0].total_tokens, 20);
    Ok(())
}

#[test]
fn v4_rekeys_only_tools_with_a_committed_snapshot() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let connection = Connection::open(temp.path().join("usage.sqlite3"))?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    for sql in &MIGRATIONS[..3] {
        connection.execute_batch(sql)?;
    }
    connection.pragma_update(None, "application_id", APPLICATION_ID)?;
    connection.pragma_update(None, "user_version", 3)?;
    connection.execute_batch(
        "INSERT INTO usage_records (tool, time, day, workspace_key, i, o, cr, cc, req, latency_ms)
         VALUES ('codex', 1, '2026-12-01', '/project', 10, 20, 0, 0, 1, 100),
                ('claude-code', 1, '2026-12-01', '/project', 50, 20, 0, 0, 1, 300);
         INSERT INTO event_counts (tool, day, name, count)
         VALUES ('codex', '2026-12-01', 'invoke', 1), ('claude-code', '2026-12-01', 'invoke', 1);
         INSERT INTO scan_state (tool, identity) VALUES ('codex', x'01'), ('claude-code', x'01');
         INSERT INTO scan_files (tool, path, payload)
         VALUES ('codex', x'01', x'02'), ('claude-code', x'01', x'02');",
    )?;
    drop(connection);

    let (mut writer, reader) = Writer::open(temp.path())?;
    assert!(writer.checkpoint(Tool::Codex)?.is_none());
    assert!(writer.checkpoint(Tool::ClaudeCode)?.is_none());
    let cached_files: i64 =
        writer
            .connection
            .query_row("SELECT count(*) FROM scan_files", [], |row| row.get(0))?;
    assert_eq!(cached_files, 0);
    let settings = PriceSettings::default();
    let previous = reader.records(&Filter::default(), 10, RecordPage::Offset(0), &settings)?;
    assert_eq!(previous.total, 2);
    assert_eq!(previous.rows[0].record.metadata.latency_ms, Some(300));
    assert!(!previous.rows[0].record.metadata.latency_approx);
    assert_eq!(
        stored_events(&writer.connection, Tool::Codex)?["invoke"].1,
        1
    );
    let claude_events = stored_events(&writer.connection, Tool::ClaudeCode)?;

    let rows = [usage_row(b"new-key", request(1, 100))];
    assert!(writer.sync(Tool::Codex, &rows, &[], &[], &checkpoint())?);
    let current = reader.records(&Filter::default(), 10, RecordPage::Offset(0), &settings)?;
    assert_eq!(current.total, 2);
    assert_eq!(current.rows[0].record.tool, Tool::Codex);
    assert_eq!(current.rows[0].total_tokens, 120);
    assert_eq!(current.rows[1].record.tool, Tool::ClaudeCode);
    assert_eq!(current.rows[1].total_tokens, 70);
    assert_eq!(
        stored_usage(&writer.connection, Tool::Codex)?[b"new-key".as_slice()].1,
        100
    );
    assert!(stored_events(&writer.connection, Tool::Codex)?.is_empty());
    assert_eq!(
        stored_events(&writer.connection, Tool::ClaudeCode)?,
        claude_events
    );
    Ok(())
}

#[test]
fn sync_only_writes_changed_usage_and_event_rows() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let original = checkpoint();
    let mut rows = [
        usage_row(b"one", request(1, 100)),
        usage_row(b"two", request(2, 200)),
    ];
    let mut events = [
        event("same"),
        event("duplicate"),
        event("duplicate"),
        event("old"),
    ];
    assert!(writer.sync(Tool::Codex, &rows, &events, &[], &original)?);
    let usage_ids = stored_usage(&writer.connection, Tool::Codex)?;
    let event_ids = stored_events(&writer.connection, Tool::Codex)?;
    assert_eq!(event_ids["duplicate"].1, 2);

    let mut delta = CheckpointUpdate {
        identity: original.identity,
        reset: false,
        changed: BTreeMap::new(),
        removed: Vec::new(),
    };
    rows.reverse();
    events.reverse();
    let before = total_changes(&writer.connection)?;
    assert!(!writer.sync(Tool::Codex, &rows, &events, &[], &delta)?);
    assert_eq!(total_changes(&writer.connection)?, before);

    delta
        .changed
        .insert(b"one.jsonl".to_vec(), b"checkpoint only".to_vec());
    assert!(!writer.sync(Tool::Codex, &rows, &events, &[], &delta)?);
    assert_eq!(
        writer
            .checkpoint(Tool::Codex)?
            .expect("committed cache")
            .files,
        delta.changed
    );
    delta.changed.clear();

    let before = total_changes(&writer.connection)?;
    rows[0].record.metadata.model_provider = Some("observed".into());
    assert!(writer.sync(Tool::Codex, &rows, &events, &[], &delta)?);
    // 1 updated usage row + 1 deleted rollup row + 1 inserted rollup row for that day.
    assert_eq!(total_changes(&writer.connection)?, before + 3);
    assert_eq!(stored_usage(&writer.connection, Tool::Codex)?, usage_ids);
    let details = reader.records(
        &Filter::default(),
        10,
        RecordPage::Offset(0),
        &PriceSettings::default(),
    )?;
    assert_eq!(
        details.rows[0].record.metadata.model_provider.as_deref(),
        Some("observed")
    );

    let before = total_changes(&writer.connection)?;
    let events = [event("same"), event("duplicate"), event("new")];
    assert!(writer.sync(Tool::Codex, &rows, &events, &[], &delta)?);
    assert_eq!(total_changes(&writer.connection)?, before + 3);
    let saved_events = stored_events(&writer.connection, Tool::Codex)?;
    assert_eq!(saved_events["same"], event_ids["same"]);
    assert_eq!(saved_events["duplicate"], (event_ids["duplicate"].0, 1));
    assert_eq!(saved_events["new"].1, 1);
    assert!(!saved_events.contains_key("old"));

    let before = total_changes(&writer.connection)?;
    let [two, one] = rows;
    let rows = [two, one, usage_row(b"three", request(3, 300))];
    assert!(writer.sync(Tool::Codex, &rows, &events, &[], &delta)?);
    // 1 inserted usage row + 1 deleted rollup row + 1 inserted rollup row for that day.
    assert_eq!(total_changes(&writer.connection)?, before + 3);
    let appended = stored_usage(&writer.connection, Tool::Codex)?;
    assert_eq!(appended[b"three".as_slice()].1, 300);
    for (key, previous) in &usage_ids {
        assert_eq!(appended[key], *previous);
    }
    Ok(())
}

#[test]
fn failed_cache_write_rolls_back_usage_events_and_sessions() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let original = checkpoint();
    let original_rows = [
        usage_row(b"update", request(1, 100)),
        usage_row(b"remove", request(2, 200)),
    ];
    let original_events = [event("old")];
    let before = [indexed(b"root", "old")];
    writer.sync(
        Tool::Codex,
        &original_rows,
        &original_events,
        &before,
        &original,
    )?;
    let saved_usage = stored_usage(&writer.connection, Tool::Codex)?;
    let saved_events = stored_events(&writer.connection, Tool::Codex)?;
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
    let rows = [
        usage_row(b"update", request(1, 300)),
        usage_row(b"insert", request(3, 400)),
    ];
    let events = [event("new")];
    let after = [indexed(b"root", "new")];
    assert!(
        writer
            .sync(Tool::Codex, &rows, &events, &after, &delta)
            .is_err()
    );
    assert_eq!(reader.sessions(Tool::Codex)?[0].session, before[0]);
    let saved = writer.checkpoint(Tool::Codex)?.expect("original cache");
    assert_eq!(saved.files, original.changed);
    assert_eq!(stored_usage(&writer.connection, Tool::Codex)?, saved_usage);
    assert_eq!(
        stored_events(&writer.connection, Tool::Codex)?,
        saved_events
    );
    let settings = PriceSettings::default();
    assert_eq!(
        reader
            .usage(&Filter::default(), &settings)?
            .totals
            .total_tokens,
        340
    );

    writer
        .connection
        .execute_batch("DROP TRIGGER fail_checkpoint;")?;
    assert!(writer.sync(Tool::Codex, &rows, &events, &after, &delta)?);
    assert_eq!(reader.sessions(Tool::Codex)?[0].session, after[0]);
    let committed = stored_usage(&writer.connection, Tool::Codex)?;
    assert_eq!(
        committed[b"update".as_slice()],
        (saved_usage[b"update".as_slice()].0, 300)
    );
    assert_eq!(committed[b"insert".as_slice()].1, 400);
    assert!(!committed.contains_key(b"remove".as_slice()));
    let committed_events = stored_events(&writer.connection, Tool::Codex)?;
    assert_eq!(committed_events["new"].1, 1);
    assert!(!committed_events.contains_key("old"));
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
        740
    );
    Ok(())
}

#[test]
fn aggregation_prices_standard_and_long_requests_separately() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let records = [
        usage_row(b"one", request(1, 150_000)),
        usage_row(b"two", request(2, 150_000)),
        usage_row(b"three", request(3, 300_000)),
    ];
    writer.sync(Tool::Codex, &records, &[], &[], &checkpoint())?;
    let settings = PriceSettings::default();
    let rates: Vec<String> = writer
        .connection
        .prepare("SELECT rate_key FROM usage_records ORDER BY time")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    assert_eq!(rates, ["std", "std", "long"]);
    let usage = reader.usage(&Filter::default(), &settings)?;
    let detail = reader.records(&Filter::default(), 10, RecordPage::Offset(0), &settings)?;
    let detail_cost: f64 = detail.rows.iter().map(|row| row.quote.cost_cny).sum();
    assert!((usage.totals.cost_cny - detail_cost).abs() < 1e-9);
    assert_eq!(usage.totals.total_tokens, 600_060);
    Ok(())
}
#[test]
fn upgrading_v5_preserves_checkpoint_and_usage_groups() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = Connection::open(temp.path().join("usage.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    for sql in &MIGRATIONS[..5] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 5)?;
    db.execute_batch(
        "INSERT INTO scan_state (tool, identity) VALUES ('codex', x'01');
         INSERT INTO scan_files (tool, path, payload) VALUES ('codex', x'02', x'03');
         WITH fixture(time, day, name, rate, i, cc, cs, req, credits) AS (VALUES
             (1, '2026-12-01', 'Zulu', 'std', 60, 10, 20, 2, 0.0),
             (2, '2026-12-01', 'Zulu', 'std', 70, 40, NULL, 3, 0.0),
             (3, '2026-12-01', 'Zulu', 'std', 80, 30, NULL, 0, 2.5),
             (4, '2026-12-01', 'Zulu', NULL, 150000, 0, NULL, 1, 0.0),
             (5, '2026-12-01', 'Zulu', NULL, 300000, 0, NULL, 2, 0.0),
             (6, '2026-12-01', 'Alpha', 'std', 75, 0, NULL, 1, 0.0),
             (0, '2026-12-01', 'Zulu', 'std', 1000, 0, NULL, 1, 0.0),
             (7, '2026-11-30', 'Zulu', 'std', 1000, 0, NULL, 1, 0.0),
             (8, '2026-12-01', 'Zulu', 'std', 1000, 0, NULL, 1, 0.0)
         )
         INSERT INTO usage_records
             (tool, time, day, workspace_key, workspace_name, model, model_display, model_resolved,
              rate_key, i, o, cr, cc, cs, req, credits, record_key)
         SELECT 'codex', time, day, '/project', name, 'gpt-5.6', 'gpt-5.6', 'gpt-5.6',
                rate, i, 20, 0, cc, cs, req, credits, CAST(time AS BLOB)
         FROM fixture;",
    )?;
    drop(db);

    let filter = Filter {
        start: Some("2026-12-01".into()),
        end: Some("2026-12-01".into()),
        from: Some(1),
        to: Some(8),
        ..Filter::default()
    };
    let settings = PriceSettings::default();
    let before = Reader::open(temp.path())?;
    let detail = before.records(&filter, 10, RecordPage::Offset(0), &settings)?;
    assert_eq!(detail.total, 6);
    let detail_cost: f64 = detail.rows.iter().map(|row| row.quote.cost_cny).sum();
    let check_summary = |reader: &Reader| -> Result<()> {
        let usage = reader.usage(&filter, &settings)?;
        assert_eq!(usage.totals.requests, 9);
        assert_eq!(usage.totals.total_tokens, 450_485);
        assert!((usage.totals.credits - 2.5).abs() < 1e-9);
        assert!((usage.totals.cost_cny - detail_cost).abs() < 1e-9);
        assert_eq!(usage.workspaces["/project"].0, "Alpha");
        Ok(())
    };
    check_summary(&before)?;

    let (writer, after) = Writer::open(temp.path())?;
    let checkpoint = writer
        .checkpoint(Tool::Codex)?
        .expect("retained checkpoint");
    assert_eq!(checkpoint.identity, [1]);
    assert_eq!(checkpoint.files, BTreeMap::from([(vec![2], vec![3])]));
    check_summary(&after)?;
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
    row.metadata.latency_approx = true;
    row.metadata.first_token_ms = Some(350);
    row.metadata.duration_ms = Some(750);
    row.metadata.ttft_approx = true;
    row.metadata.cost_estimated = true;
    row.metadata.credits = 2.5;
    writer.sync(
        Tool::Codex,
        &[
            usage_row(b"cash", request(1, 100)),
            usage_row(b"credit", row.clone()),
        ],
        &[],
        &[],
        &checkpoint(),
    )?;
    let page = reader.records(
        &Filter::default(),
        10,
        RecordPage::Offset(0),
        &PriceSettings::default(),
    )?;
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

#[test]
fn read_only_open_validates_the_ledger_without_migrating() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("usage.sqlite3");
    assert!(Reader::open(temp.path()).is_err());
    assert!(!path.exists());

    let connection = Connection::open(path)?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.execute_batch(SCHEMA_V1)?;
    connection.pragma_update(None, "user_version", 1)?;
    assert!(Reader::open(temp.path()).is_err());

    connection.pragma_update(None, "application_id", APPLICATION_ID)?;
    connection.execute(
        "INSERT INTO usage_records (tool, time, day, workspace_key, i, o, cr, cc, req)
         VALUES ('codex', 42, '2026-12-01', '/project', 16, 4, 0, 0, 1)",
        [],
    )?;
    let reader = Reader::open(temp.path())?;
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(usage.totals.total_tokens, 20);
    assert!(!temp.path().join("usage.lock").exists());
    let version: i32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(version, 1);

    connection.pragma_update(None, "user_version", MIGRATIONS.len() + 1)?;
    assert!(Reader::open(temp.path()).is_err());
    connection.pragma_update(None, "user_version", 0)?;
    assert!(Reader::open(temp.path()).is_err());
    Ok(())
}

#[test]
fn record_cursor_handles_equal_timestamps_newer_rows_and_a_deleted_anchor() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, _) = Writer::open(temp.path())?;
    let reader = Reader::open(temp.path())?;
    let mut outside = request(1, 99);
    outside.workspace_key = "/outside".into();
    let mut records = vec![
        usage_row(b"lower", request(2, 20)),
        usage_row(b"anchor", request(2, 30)),
        usage_row(b"upper", request(2, 40)),
        usage_row(b"older", request(1, 10)),
        usage_row(b"outside", outside),
    ];
    writer.sync(Tool::Codex, &records, &[], &[], &checkpoint())?;

    let filter = Filter {
        workspace: vec!["/project".into()],
        ..Filter::default()
    };
    let settings = PriceSettings::default();
    let inputs = |page: &super::Page| {
        page.rows
            .iter()
            .map(|row| row.record.tokens.input_other)
            .collect::<Vec<_>>()
    };
    let first = reader.records(&filter, 2, RecordPage::Offset(0), &settings)?;
    assert_eq!(inputs(&first), [40, 30]);
    assert_eq!(first.total, 4);
    let cursor = first.next_cursor.expect("two more matching records");
    let cursor = cursor.to_string().parse::<RecordCursor>()?;

    let offset = reader.records(&filter, 2, RecordPage::Offset(1), &settings)?;
    assert_eq!(offset.offset, Some(1));
    assert_eq!(inputs(&offset), [30, 20]);

    records.remove(1);
    records.extend([
        usage_row(b"newer-tie", request(2, 50)),
        usage_row(b"latest", request(3, 60)),
    ]);
    writer.sync(Tool::Codex, &records, &[], &[], &checkpoint())?;

    let next = reader.records(&filter, 2, RecordPage::After(cursor), &settings)?;
    assert_eq!(inputs(&next), [20, 10]);
    assert_eq!(next.total, 5);
    assert_eq!(next.offset, None);
    assert_eq!(next.next_cursor, None);
    Ok(())
}

#[test]
fn global_feed_keeps_tie_breaks_and_counts_partial_and_past_end_pages() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut first = request(100, 10);
    first.session = Some("session".into());
    let mut second = usage_row(b"second", request(200, 20));
    second.session_key = Some(Arc::new(indexed(b"a", "session").key));
    writer.sync(
        Tool::Codex,
        &[usage_row(b"first", first), second],
        &[],
        &[],
        &checkpoint(),
    )?;
    let mut other = request(200, 30);
    other.tool = Tool::Omp;
    other.session = Some(String::new());
    writer.sync(
        Tool::Omp,
        &[usage_row(b"other", other)],
        &[],
        &[],
        &checkpoint(),
    )?;
    let filter = Filter::default();
    assert_eq!(
        reader.session_counts_for_filter(&filter)?,
        BTreeMap::from([(Tool::Codex.id().to_owned(), 1)])
    );
    let settings = PriceSettings::default();
    let first = reader.records(&filter, 1, RecordPage::Offset(0), &settings)?;
    assert_eq!(first.total, 3);
    assert_eq!(first.rows[0].record.tool, Tool::Omp);
    let after = RecordPage::After(first.next_cursor.expect("two more requests"));
    let remaining = reader.records(&filter, 3, after, &settings)?;
    assert_eq!(remaining.total, 3);
    assert_eq!(remaining.rows[0].record.tokens.input_other, 20);
    assert_eq!(remaining.rows[1].record.tokens.input_other, 10);
    assert_eq!(remaining.next_cursor, None);
    let tail = reader.records(&filter, 3, RecordPage::Offset(2), &settings)?;
    assert_eq!(tail.rows[0].record.time, 100);
    assert_eq!(tail.total, 3);
    let past_end = reader.records(&filter, 2, RecordPage::Offset(5), &settings)?;
    assert!(past_end.rows.is_empty());
    assert_eq!(past_end.total, 3);
    Ok(())
}

#[test]
fn record_cursor_rejects_malformed_pairs() {
    for input in [
        "",
        "1",
        "1:",
        ":2",
        "1:2:3",
        "1.5:2",
        "1: 2",
        "9223372036854775808:2",
    ] {
        assert!(input.parse::<RecordCursor>().is_err(), "{input:?}");
    }
}

#[test]
fn daily_rollups_match_raw_records_across_updates_deletes_and_millisecond_bounds() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut raw_reader = reader.clone();
    raw_reader.has_rollups = false;

    let mut day1_a = request(1_000, 100);
    day1_a.day = "2026-12-01".into();
    let mut day1_b = request(2_000, 150);
    day1_b.day = "2026-12-01".into();
    day1_b.metadata.credits = 1.25;
    let mut day2_a = request(10_000, 200);
    day2_a.day = "2026-12-02".into();
    let mut day2_b = request(20_000, 300);
    day2_b.day = "2026-12-02".into();
    day2_b.cache_creation_short = Some(50);
    day2_b.cache_creation_long = Some(60);
    day2_b.tokens.input_cache_creation = 100; // cs + cl > cc anomaly
    let mut day3 = request(30_000, 400);
    day3.day = "2026-12-03".into();

    writer.sync(
        Tool::Codex,
        &[
            usage_row(b"d1a", day1_a.clone()),
            usage_row(b"d1b", day1_b.clone()),
            usage_row(b"d2a", day2_a.clone()),
            usage_row(b"d2b", day2_b.clone()),
            usage_row(b"d3", day3.clone()),
        ],
        &[],
        &[],
        &checkpoint(),
    )?;

    let settings = PriceSettings::default();
    let assert_parity = |filter: &Filter| -> Result<()> {
        let rolled = reader.usage(filter, &settings)?;
        let direct = raw_reader.usage(filter, &settings)?;
        let totals = reader.usage_totals(filter, &settings)?;
        let daily = reader.daily_totals(filter, &settings)?;
        assert_eq!(
            serde_json::to_value(totals)?,
            serde_json::to_value(&rolled.totals)?
        );
        assert_eq!(
            serde_json::to_value(daily)?,
            serde_json::to_value(&rolled.daily)?
        );
        assert_eq!(rolled.totals.requests, direct.totals.requests);
        assert_eq!(rolled.totals.total_tokens, direct.totals.total_tokens);
        assert_eq!(rolled.totals.tokens, direct.totals.tokens);
        assert!((rolled.totals.credits - direct.totals.credits).abs() < 1e-9);
        assert!((rolled.totals.cost_cny - direct.totals.cost_cny).abs() < 1e-9);
        assert_eq!(rolled.daily.len(), direct.daily.len());
        assert_eq!(rolled.workspaces.len(), direct.workspaces.len());
        Ok(())
    };

    assert_parity(&Filter::default())?;
    assert_parity(&Filter {
        start: Some("2026-12-01".into()),
        end: Some("2026-12-03".into()),
        to: Some(35_000),
        ..Filter::default()
    })?;
    // Crosses day2 boundary while fully including day3 and excluding day1.
    assert_parity(&Filter {
        from: Some(15_000),
        to: Some(35_000),
        ..Filter::default()
    })?;
    // Crosses both day1 and day2.
    assert_parity(&Filter {
        from: Some(1_500),
        to: Some(15_000),
        ..Filter::default()
    })?;

    // Move d2a onto day3 and delete d1b; both old and new day rollups must stay exact.
    day2_a.day = "2026-12-03".into();
    day2_a.time = 35_000;
    writer.sync(
        Tool::Codex,
        &[
            usage_row(b"d1a", day1_a),
            usage_row(b"d2a", day2_a),
            usage_row(b"d2b", day2_b),
            usage_row(b"d3", day3),
        ],
        &[],
        &[],
        &checkpoint(),
    )?;
    assert_parity(&Filter::default())?;
    assert_parity(&Filter {
        from: Some(15_000),
        to: Some(32_000),
        ..Filter::default()
    })?;
    Ok(())
}

#[test]
fn v11_read_only_omits_ttft_until_v12_rebuilds_rollups() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = Connection::open(temp.path().join("usage.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    for sql in &MIGRATIONS[..8] {
        db.execute_batch(sql)?;
    }
    // Let V9 populate a real pre-TTFT bucket with speed data.
    db.execute(
        "INSERT INTO usage_records (tool,time,day,workspace_key,model,model_display,model_resolved,
            rate_key,i,o,cr,cc,req,record_key,first_token_ms,ttft_approx,duration_ms)
         VALUES ('codex',1000,'2026-12-01','/project','gpt-5.6','gpt-5.6','gpt-5.6',
            'std',100,200,0,0,1,x'01',125,1,1000)",
        [],
    )?;
    for sql in &MIGRATIONS[8..11] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 11)?;
    let filter = Filter::default();
    let pricing = PriceSettings::default();
    let old = Reader::open(temp.path())?;
    let totals = old.usage(&filter, &pricing)?.totals;
    assert_eq!(totals.requests, 1);
    assert_eq!(totals.avg_speed_tok_s(), Some(200.0));
    assert_eq!(totals.avg_ttft_ms(), None);
    assert_eq!(totals.ttft_count, 0);
    assert!(!totals.avg_ttft_approx());
    assert_eq!(super::ledger_identity(&db)?.1, 11);
    drop(old);
    drop(db);

    let (_writer, reader) = Writer::open(temp.path())?;
    let connection = reader.connection()?;
    assert_eq!(
        usize::try_from(super::ledger_identity(&connection)?.1)?,
        MIGRATIONS.len()
    );
    let totals = reader.usage(&filter, &pricing)?.totals;
    assert_eq!(totals.requests, 1);
    assert_eq!(totals.avg_speed_tok_s(), Some(200.0));
    assert_eq!(totals.avg_ttft_ms(), Some(125));
    assert_eq!(totals.ttft_count, 1);
    assert!(totals.avg_ttft_approx());
    Ok(())
}

#[test]
fn ttft_rollups_match_raw_and_individual_records_at_sample_boundaries() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut raw = reader.clone();
    raw.has_rollups = false;
    let pricing = PriceSettings::default();
    let mut pricer = dm_core::Pricer::new(&pricing);
    let mut individual = super::Usage::default();
    let mut rows = Vec::new();
    for (key, ft, req, est, approx) in [
        (1_u8, Some(1), 1, 0, false),
        (2, Some(600_000), 1, 0, true),
        (3, Some(600_001), 1, 0, true),
        (4, Some(300), 1, 1, true),
        (5, Some(200), 2, 0, false),
        (6, Some(0), 1, 0, false),
        (7, None, 1, 0, false),
        (8, Some(-1), 1, 0, false),
    ] {
        let mut record = request(i64::from(key), 10);
        record.rate_key = Some("std".into());
        record.requests = req;
        record.metadata.first_token_ms = ft;
        record.metadata.estimated_requests = est;
        record.metadata.ttft_approx = approx;
        individual.add_record(&record, &pricer.quote(&record), true);
        rows.push(usage_row(&[key], record));
    }
    writer.sync(Tool::Codex, &rows, &[], &[], &checkpoint())?;
    let rolled = reader.usage(&Filter::default(), &pricing)?;
    let direct = raw.usage(&Filter::default(), &pricing)?;
    for usage in [&individual, &rolled, &direct] {
        for totals in [
            &usage.totals,
            &usage.daily["2026-12-01"],
            &usage.tools[Tool::Codex.id()],
            &usage.models["gpt-5.6"],
            &usage.workspaces["/project"].1,
        ] {
            assert_eq!(totals.ttft_sum_ms, 600_001);
            assert_eq!(totals.ttft_count, 2);
            assert_eq!(totals.ttft_approx_count, 1);
            assert_eq!(totals.avg_ttft_ms(), Some(300_001));
            assert!(!totals.avg_ttft_approx());
        }
    }
    // The lower time bound splits the bucket, leaving only the approximate sample.
    let partial = Filter {
        from: Some(2),
        ..Filter::default()
    };
    for source in [&reader, &raw] {
        let totals = source.usage(&partial, &pricing)?.totals;
        assert_eq!(totals.ttft_count, 1);
        assert_eq!(totals.avg_ttft_ms(), Some(600_000));
        assert!(totals.avg_ttft_approx());
    }
    rows[0].record.metadata.first_token_ms = None;
    writer.sync(Tool::Codex, &rows, &[], &[], &checkpoint())?;
    let refreshed = reader.usage(&Filter::default(), &pricing)?.totals;
    assert_eq!(refreshed.ttft_count, 1);
    assert!(refreshed.avg_ttft_approx());
    Ok(())
}

#[test]
fn upgrading_v6_backfills_daily_rollups_without_rescan() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = Connection::open(temp.path().join("usage.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    for sql in &MIGRATIONS[..6] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 6)?;
    db.execute(
        "INSERT INTO usage_records (tool,time,day,workspace_key,model,model_display,model_resolved,rate_key,i,o,cr,cc,req,record_key)
         VALUES ('codex',1000,'2026-12-01','/project','gpt-5.6','gpt-5.6','gpt-5.6','std',100,20,0,0,1,x'01')",
        [],
    )?;
    drop(db);

    let (_writer, reader) = Writer::open(temp.path())?;
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(usage.totals.requests, 1);
    assert_eq!(usage.totals.total_tokens, 120);
    Ok(())
}

fn file_cp(
    path: &[u8],
    priority: usize,
    mtime_ns: i64,
    record_count: u64,
) -> dm_core::SourceFileCheckpoint {
    dm_core::SourceFileCheckpoint {
        path: path.to_vec(),
        priority,
        mtime_ns,
        size: 100,
        deps_hash: Vec::new(),
        format: 0,
        record_count,
        cursor_blob: None,
    }
}

#[test]
fn delta_conflict_deletion_returns_runner_up_for_rescan() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;

    let mut first = request(1_000, 100);
    first.workspace_key = "/first".into();
    first.workspace_name = "first".into();
    let mut second = request(1_000, 100);
    second.workspace_key = "/second".into();
    second.workspace_name = "second".into();

    let initial = dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"active.jsonl", 0, 100, 1),
                rows: vec![usage_row(b"resp-1", first)],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"copied.jsonl", 0, 200, 1),
                rows: vec![usage_row(b"resp-1", second.clone())],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    };
    let outcome = writer.apply_delta(&initial)?;
    assert!(outcome.changed);
    assert_eq!(outcome.rescan_paths, [] as [std::path::PathBuf; 0]);
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert!(usage.workspaces.contains_key("/first"));
    assert!(!usage.workspaces.contains_key("/second"));

    // Remove the winning file; dm-store must report `copied.jsonl` as runner-up.
    let removal = dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: false,
        actions: vec![dm_core::FileAction::Remove {
            path: b"active.jsonl".to_vec(),
        }],
    };
    let outcome = writer.apply_delta(&removal)?;
    assert!(outcome.changed);
    assert_eq!(
        outcome.rescan_paths,
        [std::path::PathBuf::from("copied.jsonl")]
    );

    // Rescanning the runner-up restores the record with `/second` workspace.
    let followup = dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: false,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"copied.jsonl", 0, 200, 1),
            rows: vec![usage_row(b"resp-1", second)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    };
    assert!(writer.apply_delta(&followup)?.changed);
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(usage.totals.requests, 1);
    assert!(usage.workspaces.contains_key("/second"));
    assert!(!usage.workspaces.contains_key("/first"));
    Ok(())
}

#[test]
fn delta_timing_patch_and_extra_metadata_preserve_row_id() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut rec = request(2_000, 80);
    rec.tool = Tool::ClaudeCode;
    rec.metadata.latency_ms = Some(550);
    rec.metadata.latency_approx = true;
    rec.metadata
        .extra
        .insert("finishReason".into(), serde_json::json!("end_turn"));

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"s.jsonl", 0, 100, 1),
            rows: vec![usage_row(b"msg-1", rec)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    let before_ids = stored_usage(&writer.connection, Tool::ClaudeCode)?;

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Append(dm_core::FileContribution {
            checkpoint: file_cp(b"s.jsonl", 0, 200, 1),
            rows: Vec::new(),
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: vec![dm_core::TimingPatch {
                record_key: b"msg-1".to_vec(),
                latency_ms: Some(800),
                latency_approx: true,
                first_token_ms: Some(150),
                ttft_approx: true,
            }],
            is_account_cache: false,
        })],
    })?;
    assert_eq!(
        stored_usage(&writer.connection, Tool::ClaudeCode)?,
        before_ids
    );
    let page = reader.records(
        &Filter::default(),
        10,
        RecordPage::Offset(0),
        &PriceSettings::default(),
    )?;
    assert_eq!(page.rows[0].record.metadata.latency_ms, Some(800));
    assert_eq!(page.rows[0].record.metadata.first_token_ms, Some(150));
    assert_eq!(
        page.rows[0].record.metadata.extra.get("finishReason"),
        Some(&serde_json::json!("end_turn"))
    );
    Ok(())
}

#[test]
fn kimi_touch_stamp_persists_cursor_without_changing_usage() -> Result<()> {
    use dm_core::{FileAction, FileContribution, SourceDelta};

    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut record = request(3_000, 50);
    record.tool = Tool::KimiCode;
    record.metadata.reasoning_effort = Some("high".into());
    let mut cp = file_cp(b"wire.jsonl", 0, 100, 1);
    cp.cursor_blob = Some(b"cursor-high".to_vec());
    let mut delta = SourceDelta {
        tool: Tool::KimiCode,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: true,
        actions: vec![FileAction::Replace(FileContribution {
            checkpoint: cp.clone(),
            rows: vec![usage_row(b"kimi-1", record)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    };
    writer.apply_delta(&delta)?;
    let before = reader.usage(&Filter::default(), &PriceSettings::default())?;

    cp.size += 50;
    cp.cursor_blob = Some(b"cursor-max".to_vec());
    delta.reset = false;
    delta.actions = vec![FileAction::TouchStamp(cp)];
    assert!(!writer.apply_delta(&delta)?.changed);
    drop(writer);
    drop(reader);

    let (writer, reader) = Writer::open(temp.path())?;
    let restored = writer.load_checkpoint(Tool::KimiCode)?.expect("checkpoint");
    let [file] = restored.files.as_slice() else {
        panic!("expected a single wire checkpoint");
    };
    assert_eq!(file.cursor_blob.as_deref(), Some(b"cursor-max".as_slice()));
    assert_eq!(file.record_count, 1);
    let after = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(after.totals.requests, before.totals.requests);
    assert_eq!(after.totals.total_tokens, before.totals.total_tokens);
    assert!((after.totals.cost_cny - before.totals.cost_cny).abs() < f64::EPSILON);
    Ok(())
}

#[test]
fn delta_backfills_kimi_workspace() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let key = SessionKey {
        scope: b"root\0wd_demo".to_vec(),
        id: "session_12345678".into(),
    };
    let mut wire_row = request(3_000, 50);
    wire_row.tool = Tool::KimiCode;
    wire_row.workspace_key = "__unknown__".into();
    wire_row.workspace_name = "未知工作区".into();
    wire_row.session = Some(key.id.clone());
    let mut usage = usage_row(b"kimi-1", wire_row);
    usage.session_key = Some(Arc::new(key.clone()));

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::KimiCode,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: true,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"wire.jsonl", 0, 100, 1),
            rows: vec![usage],
            events: Vec::new(),
            observations: vec![dm_core::SessionObservationRow {
                key: key.clone(),
                workspace: Workspace::from_path(None),
                title: None,
                created_at: Some(3_000),
                updated_at: Some(3_000),
                archived: false,
                relation: dm_core::SessionRelation::default(),
                from_state: false,
            }],
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::KimiCode,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: false,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"state.json", 0, 200, 0),
            rows: Vec::new(),
            events: Vec::new(),
            observations: vec![dm_core::SessionObservationRow {
                key,
                workspace: Workspace::from_path(Some("/work/demo")),
                title: Some("Demo".into()),
                created_at: Some(3_000),
                updated_at: Some(3_500),
                archived: false,
                relation: dm_core::SessionRelation::default(),
                from_state: true,
            }],
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    let summary = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert!(summary.workspaces.contains_key("/work/demo"));
    assert!(!summary.workspaces.contains_key("__unknown__"));
    Ok(())
}

#[test]
fn delta_reconciles_cursor_days_and_rebounds_on_remove() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut cell = request(4_000, 46);
    cell.tool = Tool::Cursor;
    cell.model = "GROK-4.7".into();
    cell.model_display = "GROK-4.7".into();
    cell.model_resolved = "GROK-4.7".into();
    cell.session = Some("cursor".into());
    cell.requests = 0;
    cell.tokens = Tokens {
        input_other: 46,
        ..Tokens::default()
    };
    let mut local_grok = request(4_500, 31);
    local_grok.tool = Tool::Cursor;
    local_grok.model = "grok-4.7".into();
    local_grok.model_display = "grok-4.7".into();
    local_grok.model_resolved = "grok-4.7".into();
    local_grok.tokens = Tokens {
        input_other: 31,
        ..Tokens::default()
    };
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Cursor,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"cursor-usage.json", 0, 100, 1),
                rows: vec![usage_row(b"cell-1", cell)],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: true,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"usage.json", 0, 200, 1),
                rows: vec![usage_row(b"grok-1", local_grok)],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;
    let cursor_filter = Filter {
        tool: vec!["cursor".into()],
        ..Filter::default()
    };
    let summary = reader.usage(&cursor_filter, &PriceSettings::default())?;
    assert_eq!(summary.totals.total_tokens, 46);
    assert_eq!(summary.totals.requests, 1);

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Cursor,
        parser_version: 8,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Remove {
            path: b"usage.json".to_vec(),
        }],
    })?;
    let summary = reader.usage(&cursor_filter, &PriceSettings::default())?;
    assert_eq!(summary.totals.total_tokens, 46);
    assert_eq!(summary.totals.requests, 0);
    Ok(())
}

#[test]
fn local_device_and_excluded_device_tools_filter_rollups_and_records() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let mut local_codex = request(1_000, 10);
    local_codex.tool = Tool::Codex;
    let mut wsl_codex = request(2_000, 20);
    wsl_codex.tool = Tool::Codex;
    wsl_codex.metadata.device = Some("wsl:Ubuntu:u1".to_owned());
    let mut wsl_kimi = request(3_000, 30);
    wsl_kimi.tool = Tool::KimiCode;
    wsl_kimi.metadata.device = Some("wsl:Ubuntu:u1".to_owned());

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 8,
        config_hash: b"c".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"win.jsonl", 0, 100, 1),
                rows: vec![usage_row(b"win-1", local_codex)],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"wsl.jsonl", 0, 200, 1),
                rows: vec![usage_row(b"wsl-1", wsl_codex)],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::KimiCode,
        parser_version: 8,
        config_hash: b"k".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"wsl-kimi.jsonl", 0, 300, 1),
            rows: vec![usage_row(b"kimi-1", wsl_kimi)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;

    assert_eq!(
        reader.recorded_devices()?,
        vec!["local".to_owned(), "wsl:Ubuntu:u1".to_owned()]
    );

    let pricing = PriceSettings::default();
    let only_local = Filter {
        local_device: vec!["local".to_owned()],
        ..Filter::default()
    };
    assert_eq!(reader.usage(&only_local, &pricing)?.totals.total_tokens, 30);
    assert_eq!(
        reader
            .records(&only_local, 10, RecordPage::Offset(0), &pricing)?
            .total,
        1
    );

    let only_wsl = Filter {
        local_device: vec!["wsl:Ubuntu:u1".to_owned()],
        ..Filter::default()
    };
    assert_eq!(reader.usage(&only_wsl, &pricing)?.totals.total_tokens, 90);

    let hide_local_codex = Filter {
        excluded_device_tools: vec![("local".to_owned(), "codex".to_owned())],
        ..Filter::default()
    };
    assert_eq!(
        reader
            .usage(&hide_local_codex, &pricing)?
            .totals
            .total_tokens,
        90
    );
    Ok(())
}

#[test]
fn session_and_session_scope_filter_drills_down_precisely() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let key_a = dm_core::SessionKey {
        scope: b"/root-a\0wd_one".to_vec(),
        id: "session_shared01".to_owned(),
    };
    let key_b = dm_core::SessionKey {
        scope: b"/root-b\0wd_two".to_vec(),
        id: "session_shared01".to_owned(),
    };
    let mut rec_a = request(5_000, 30);
    rec_a.tool = Tool::KimiCode;
    rec_a.session = Some(key_a.id.clone());
    let mut rec_b = request(6_000, 70);
    rec_b.tool = Tool::KimiCode;
    rec_b.session = Some(key_b.id.clone());
    let mut row_a = usage_row(b"r-a", rec_a);
    row_a.session_key = Some(Arc::new(key_a.clone()));
    let mut row_b = usage_row(b"r-b", rec_b);
    row_b.session_key = Some(Arc::new(key_b.clone()));

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::KimiCode,
        parser_version: 8,
        config_hash: b"k".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"/root-a/a.jsonl", 0, 100, 1),
                rows: vec![row_a],
                events: Vec::new(),
                observations: vec![dm_core::SessionObservationRow {
                    key: key_a.clone(),
                    workspace: Workspace::from_path(Some("/work/a")),
                    title: Some("Alpha".into()),
                    created_at: Some(5_000),
                    updated_at: Some(5_000),
                    archived: false,
                    relation: dm_core::SessionRelation::default(),
                    from_state: false,
                }],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"/root-b/b.jsonl", 0, 200, 1),
                rows: vec![row_b],
                events: Vec::new(),
                observations: vec![dm_core::SessionObservationRow {
                    key: key_b.clone(),
                    workspace: Workspace::from_path(Some("/work/b")),
                    title: Some("Beta".into()),
                    created_at: Some(6_000),
                    updated_at: Some(6_000),
                    archived: false,
                    relation: dm_core::SessionRelation::default(),
                    from_state: false,
                }],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;

    let pricing = PriceSettings::default();
    let only_a = Filter {
        tool: vec!["kimi-code".to_owned()],
        session: Some("session_shared01".to_owned()),
        session_scope: Some(key_a.scope.clone()),
        ..Filter::default()
    };
    assert_eq!(reader.usage(&only_a, &pricing)?.totals.total_tokens, 50);
    assert_eq!(
        reader
            .records(&only_a, 10, RecordPage::Offset(0), &pricing)?
            .total,
        1
    );
    let files_a =
        reader.session_source_files(Tool::KimiCode, "session_shared01", Some(&key_a.scope))?;
    assert_eq!(files_a, vec![std::path::PathBuf::from("/root-a/a.jsonl")]);

    let both = Filter {
        tool: vec!["kimi-code".to_owned()],
        session: Some("session_shared01".to_owned()),
        ..Filter::default()
    };
    assert_eq!(reader.usage(&both, &pricing)?.totals.total_tokens, 140);
    Ok(())
}

#[test]
fn weighted_avg_speed_excludes_untimed_and_merges_efforts_into_one_model() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;

    let mut high = request(10_000, 100);
    high.model = "Gemini 4 Neon".into();
    high.model_display = "Gemini 4 Neon".into();
    high.model_resolved = "gemini-4-neon".into();
    high.tokens.output = 400;
    high.metadata.duration_ms = Some(2_000); // 200 tok/s
    high.metadata.reasoning_effort = Some("high".into());

    let mut low = request(20_000, 100);
    low.model = "Gemini 4 Neon".into();
    low.model_display = "Gemini 4 Neon".into();
    low.model_resolved = "gemini-4-neon".into();
    low.tokens.output = 600;
    low.metadata.latency_ms = Some(9_000);
    low.metadata.first_token_ms = Some(1_000); // gen_ms = 8000 -> 75 tok/s
    low.metadata.reasoning_effort = Some("low".into());

    // Untimed request with huge output must NOT inflate the weighted speed numerator!
    let mut untimed = request(30_000, 100);
    untimed.model = "Gemini 4 Neon".into();
    untimed.model_display = "Gemini 4 Neon".into();
    untimed.model_resolved = "gemini-4-neon".into();
    untimed.tokens.output = 99_999;

    // Burst outlier (> 10,000 tok/s) must be excluded too.
    let mut burst = request(40_000, 100);
    burst.model = "Gemini 4 Neon".into();
    burst.model_display = "Gemini 4 Neon".into();
    burst.model_resolved = "gemini-4-neon".into();
    burst.tokens.output = 50_000;
    burst.metadata.duration_ms = Some(10);

    writer.sync(
        Tool::Antigravity,
        &[
            usage_row(b"r-high", high),
            usage_row(b"r-low", low),
            usage_row(b"r-untimed", untimed),
            usage_row(b"r-burst", burst),
        ],
        &[],
        &[],
        &CheckpointUpdate {
            identity: Vec::new(),
            reset: false,
            changed: BTreeMap::new(),
            removed: Vec::new(),
        },
    )?;

    let pricing = PriceSettings::default();
    let usage = reader.usage(&Filter::default(), &pricing)?;
    // All 4 requests (including high & low efforts) MUST aggregate into ONE single model entry.
    assert_eq!(usage.models.len(), 1);
    let model_totals = &usage.models["gemini-4-neon"];
    assert_eq!(model_totals.requests, 4);
    // Weighted speed = (400 + 600) / ((2000 + 8000) / 1000) = 1000 / 10 = 100.0 tok/s.
    let speed = model_totals.avg_speed_tok_s().expect("model avg speed");
    assert!((speed - 100.0).abs() < 1e-6, "got {speed}");
    let tool_speed = usage.tools[Tool::Antigravity.id()]
        .avg_speed_tok_s()
        .expect("tool avg speed");
    assert!((tool_speed - 100.0).abs() < 1e-6, "got {tool_speed}");

    // Records page preserves individual reasoningEffort metadata per request.
    let page = reader.records(&Filter::default(), 10, RecordPage::Offset(0), &pricing)?;
    let efforts: Vec<Option<&str>> = page
        .rows
        .iter()
        .map(|r| r.record.metadata.reasoning_effort.as_deref())
        .collect();
    assert_eq!(efforts, vec![None, None, Some("low"), Some("high")]);
    Ok(())
}

#[test]
fn stream_timed_totals_matches_timed_points() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    writer.sync(
        Tool::Codex,
        &[
            usage_row(b"s1", request(1_000, 100)),
            usage_row(b"s2", request(2_000, 250)),
        ],
        &[],
        &[],
        &CheckpointUpdate {
            identity: Vec::new(),
            reset: false,
            changed: BTreeMap::new(),
            removed: Vec::new(),
        },
    )?;
    let pricing = PriceSettings::default();
    let expected = reader.timed_points(&Filter::default(), &pricing)?;
    let mut streamed = Vec::new();
    reader.stream_timed_totals(&Filter::default(), &pricing, |t, day, tokens, cost| {
        streamed.push((t, day.to_owned(), tokens, cost));
    })?;
    assert_eq!(streamed.len(), expected.len());
    for (got, exp) in streamed.iter().zip(expected.iter()) {
        assert_eq!(got.0, exp.time);
        assert_eq!(got.1, "2026-12-01");
        assert_eq!(got.2, exp.tokens);
        assert!((got.3 - exp.cost_cny).abs() < 1e-12);
    }
    Ok(())
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end fixture covering bidirectional mirror deduplication and cross-host isolation"
)]
fn antigravity_summary_mirrors_deduplicate_bidirectionally_and_preserve_isolation() -> Result<()> {
    use crate::SessionListFilter;
    use dm_core::{FileAction, FileContribution, SessionObservationRow, SourceDelta};

    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;

    let ide_scope = br"\\?\C:\Users\demo\.gemini\antigravity".to_vec();
    let cli_scope = br"\\?\C:\Users\demo\.gemini\antigravity-cli".to_vec();
    let wsl_scope = br"\\wsl.localhost\Ubuntu-22.04\home\demo\.gemini\antigravity-cli".to_vec();
    let isolated_scope = br"\\?\C:\Users\demo\alt\.gemini\antigravity-cli".to_vec();

    let obs = |scope: &[u8], id: &str, ws: &str, title: Option<&str>, from_state: bool| {
        SessionObservationRow {
            key: SessionKey {
                scope: scope.to_vec(),
                id: id.to_owned(),
            },
            workspace: Workspace::from_path(Some(ws)),
            title: title.map(str::to_owned),
            created_at: None,
            updated_at: Some(10_000),
            archived: false,
            relation: dm_core::SessionRelation::default(),
            from_state,
        }
    };

    let mut cli_usage = request(10_000, 1_500);
    cli_usage.tool = Tool::Antigravity;
    cli_usage.session = Some("cli-real".into());
    let mut ide_usage = request(11_000, 2_500);
    ide_usage.tool = Tool::Antigravity;
    ide_usage.session = Some("ide-real".into());

    writer.apply_delta(&SourceDelta {
        tool: Tool::Antigravity,
        parser_version: 11,
        config_hash: "v11".into(),
        reset: true,
        order_by_mtime: false,
        actions: vec![
            // 1. CLI has real conversation + transcript; IDE has summary mirror only.
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity-cli\conversations\cli-real.db",
                    0,
                    1,
                    1,
                ),
                rows: vec![UsageRow {
                    key: b"ag-cli-1".to_vec(),
                    record: cli_usage,
                    session_key: Some(std::sync::Arc::new(SessionKey {
                        scope: cli_scope.clone(),
                        id: "cli-real".into(),
                    })),
                }],
                events: Vec::new(),
                observations: vec![obs(&cli_scope, "cli-real", "__unknown__", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity\conversation_summaries.db",
                    1,
                    2,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![
                    obs(&ide_scope, "cli-real", r"E:\Downloads", Some("System Test"), true),
                    obs(&ide_scope, "ide-real", r"D:\Work", Some("IDE Task"), true),
                    obs(&ide_scope, "both-summary", r"C:\Reports", Some("Report"), true),
                    obs(&ide_scope, "both-concrete", r"D:\Both", Some("Both"), true),
                    obs(&ide_scope, "cross-host", r"D:\Cross", Some("Win Side"), true),
                ],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            // 2. IDE has real conversation; CLI has summary mirror only.
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity\conversations\ide-real.db",
                    0,
                    3,
                    1,
                ),
                rows: vec![UsageRow {
                    key: b"ag-ide-1".to_vec(),
                    record: ide_usage,
                    session_key: Some(std::sync::Arc::new(SessionKey {
                        scope: ide_scope.clone(),
                        id: "ide-real".into(),
                    })),
                }],
                events: Vec::new(),
                observations: vec![obs(&ide_scope, "ide-real", r"D:\Work", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity-cli\conversation_summaries.db",
                    1,
                    4,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![
                    obs(&cli_scope, "ide-real", r"D:\Work", Some("IDE Task"), true),
                    obs(&cli_scope, "both-summary", r"C:\Reports", None, true),
                ],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            // 3. Both sides have real entities -> must stay distinct.
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity\conversations\both-concrete.db",
                    0,
                    5,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![obs(&ide_scope, "both-concrete", r"D:\Both", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\.gemini\antigravity-cli\conversations\both-concrete.db",
                    0,
                    6,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![obs(&cli_scope, "both-concrete", r"D:\Both", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            // 4. Different device (WSL) and different isolated home -> must NEVER alias.
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"\\wsl.localhost\Ubuntu-22.04\home\demo\.gemini\antigravity-cli\conversations\cross-host.db",
                    0,
                    7,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![obs(&wsl_scope, "cross-host", "/home/demo", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            FileAction::Replace(FileContribution {
                checkpoint: file_cp(
                    br"C:\Users\demo\alt\.gemini\antigravity-cli\conversations\cross-host.db",
                    0,
                    8,
                    0,
                ),
                rows: Vec::new(),
                events: Vec::new(),
                observations: vec![obs(&isolated_scope, "cross-host", r"D:\Cross", None, false)],
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;

    let pricing = PriceSettings::default();
    let page = reader.list_sessions(
        &SessionListFilter {
            tool: Some(Tool::Antigravity),
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    // Expected visible sessions:
    // cli-real (1), ide-real (1), both-summary (1), both-concrete (2), cross-host (3: ide+wsl+isolated) = 8
    assert_eq!(page.total, 8);
    assert_eq!(page.items.len(), 8);
    assert_eq!(page.tool_counts.get("antigravity").copied(), Some(8));
    assert_eq!(
        reader
            .session_counts()?
            .get(Tool::Antigravity.id())
            .copied(),
        Some(8)
    );

    let cli_real = page
        .items
        .iter()
        .find(|i| i.session.key.id == "cli-real")
        .expect("cli-real visible");
    assert_eq!(cli_real.session.key.scope, cli_scope);
    assert_eq!(cli_real.session.title.as_deref(), Some("System Test"));
    assert_eq!(cli_real.tokens.total(), 1_520);

    // Passing old mirror scope resolves transparently to canonical CLI source file!
    let resolved_files =
        reader.session_source_files(Tool::Antigravity, "cli-real", Some(&ide_scope))?;
    assert_eq!(
        resolved_files,
        vec![std::path::PathBuf::from(
            r"C:\Users\demo\.gemini\antigravity-cli\conversations\cli-real.db"
        )]
    );

    let both_summary_count = page
        .items
        .iter()
        .filter(|i| i.session.key.id == "both-summary")
        .count();
    assert_eq!(both_summary_count, 1);

    Ok(())
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "end-to-end desktop host metadata, takeover, WAL preview, and metering isolation test"
)]
fn desktop_host_links_takeover_wal_preview_and_strict_metering_isolation() -> Result<()> {
    use crate::{SessionListFilter, desktop_host};
    use dm_core::{FileAction, FileContribution, SessionObservationRow, SourceDelta};
    use rusqlite::params;

    let ledger_dir = tempfile::tempdir()?;
    let host_state = tempfile::tempdir()?;
    let omp_agent = tempfile::tempdir()?;

    // 1. OMP ACP handle redirect file (`acp-handle-1` -> `omp-native-1`)
    std::fs::write(
        omp_agent.path().join("acp-session-handles.json"),
        r#"{"acp-handle-1":"omp-native-1"}"#,
    )?;

    // 2. Host `sessions.json` with Antigravity, OMP handle, and a host-only Codex thread.
    std::fs::write(
        host_state.path().join("sessions.json"),
        serde_json::json!({
            "version": 1,
            "sessions": [
                {
                    "id": "host-thread-1",
                    "agentId": "antigravity",
                    "acpSessionId": "5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a",
                    "projectPath": r"D:\Work\Alpha",
                    "title": "System Test Request",
                    "createdAt": "2026-12-15T01:00:00Z",
                    "updatedAt": "2026-12-15T02:00:00Z",
                    "origin": "desktop",
                    "model": "gemini-4-neon"
                },
                {
                    "id": "host-thread-omp",
                    "agentId": "omp",
                    "acpSessionId": "acp-handle-1",
                    "projectPath": r"D:\Work\Omp",
                    "title": "OMP Refactor",
                    "updatedAt": "2026-12-15T03:00:00Z"
                },
                {
                    "id": "host-thread-only",
                    "agentId": "codex",
                    "acpSessionId": "codex-host-only-1",
                    "projectPath": r"D:\Work\Only",
                    "title": "Draft Without Native Log",
                    "updatedAt": "2026-12-15T04:00:00Z"
                }
            ]
        })
        .to_string(),
    )?;

    // 3. Host `threads.db` in WAL mode with takeover (Antigravity -> Codex) + entries + fake usage.
    {
        let db_path = host_state.path().join("threads.db");
        let conn = Connection::open(&db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE threads (
                 session_id TEXT PRIMARY KEY,
                 agent_id TEXT,
                 acp_session_id TEXT,
                 session_json TEXT,
                 next_pos INTEGER,
                 updated_at INTEGER
             );
             CREATE TABLE entries (
                 session_id TEXT NOT NULL,
                 pos INTEGER NOT NULL,
                 turn INTEGER,
                 entry_id TEXT,
                 kind TEXT,
                 json TEXT
             );",
        )?;
        conn.execute(
            "INSERT INTO threads VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                "host-thread-1",
                "antigravity",
                "5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a",
                r#"{"title":"System Test Request","usage":{"inputTokens":999999}}"#,
                6,
                1_797_300_000_000_i64,
            ],
        )?;
        let entries = [
            (
                1,
                "user",
                r#"{"id":"e1","at":"2026-12-15T01:01:00Z","content":[{"type":"text","text":"Hello host"},{"type":"image"}]}"#,
            ),
            (
                2,
                "thought",
                r#"{"id":"e2","markdown":"secret chain of thought"}"#,
            ),
            (
                3,
                "agent",
                r#"{"id":"e3","at":"2026-12-15T01:01:05Z","markdown":"Hi from Antigravity"}"#,
            ),
            (
                4,
                "turn_end",
                r#"{"id":"e4","usage":{"inputTokens":888888,"outputTokens":777777}}"#,
            ),
            (
                5,
                "takeover",
                r#"{"id":"e5","at":"2026-12-15T01:02:00Z","fromAgentId":"antigravity","fromAcpSessionId":"5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a","toAgentId":"codex","toAcpSessionId":"codex-takeover-2"}"#,
            ),
            (
                6,
                "agent",
                r#"{"id":"e6","at":"2026-12-15T01:02:10Z","markdown":"Continued in Codex"}"#,
            ),
        ];
        for (pos, kind, json_str) in entries {
            conn.execute(
                "INSERT INTO entries VALUES (?1,?2,1,?3,?4,?5)",
                params!["host-thread-1", pos, format!("id-{pos}"), kind, json_str],
            )?;
        }
    }

    // 4. Native TokenPulse ledger with bare UUID Antigravity, OMP native ID, and Codex takeover native ID.
    let (mut writer, reader) = Writer::open(ledger_dir.path())?;
    let ag_scope = br"C:\Users\demo\.gemini\antigravity".to_vec();
    let omp_scope = br"C:\Users\demo\.omp\agent\sessions".to_vec();
    let codex_scope = br"C:\Users\demo\.codex\sessions".to_vec();

    let mut codex_rec = request(1_797_300_005_000, 3_000);
    codex_rec.tool = Tool::Codex;
    codex_rec.session = Some("codex-takeover-2".into());

    writer.apply_delta(&SourceDelta {
        tool: Tool::Antigravity,
        parser_version: 11,
        config_hash: "v11".into(),
        reset: true,
        order_by_mtime: false,
        actions: vec![FileAction::Replace(FileContribution {
            checkpoint: file_cp(
                br"C:\Users\demo\.gemini\antigravity\conversation_summaries.db",
                0,
                1,
                0,
            ),
            rows: Vec::new(),
            events: Vec::new(),
            observations: vec![SessionObservationRow {
                key: SessionKey {
                    scope: ag_scope.clone(),
                    id: "5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a".into(),
                },
                workspace: Workspace::from_path(None),
                title: Some("5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a".into()),
                created_at: None,
                updated_at: Some(1_797_299_000_000),
                archived: false,
                from_state: true,
                relation: dm_core::SessionRelation::default(),
            }],
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    writer.apply_delta(&SourceDelta {
        tool: Tool::Omp,
        parser_version: 11,
        config_hash: "v11".into(),
        reset: true,
        order_by_mtime: false,
        actions: vec![FileAction::Replace(FileContribution {
            checkpoint: file_cp(
                br"C:\Users\demo\.omp\agent\sessions\proj\omp-native-1.jsonl",
                0,
                2,
                0,
            ),
            rows: Vec::new(),
            events: Vec::new(),
            observations: vec![SessionObservationRow {
                key: SessionKey {
                    scope: omp_scope.clone(),
                    id: "omp-native-1".into(),
                },
                workspace: Workspace::from_path(Some(r"D:\Work\Omp")),
                title: None,
                created_at: None,
                updated_at: Some(1_797_300_100_000),
                archived: false,
                from_state: false,
                relation: dm_core::SessionRelation::default(),
            }],
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    writer.apply_delta(&SourceDelta {
        tool: Tool::Codex,
        parser_version: 11,
        config_hash: "v11".into(),
        reset: true,
        order_by_mtime: false,
        actions: vec![FileAction::Replace(FileContribution {
            checkpoint: file_cp(
                br"C:\Users\demo\.codex\sessions\rollout-codex-takeover-2.jsonl",
                0,
                3,
                1,
            ),
            rows: vec![UsageRow {
                key: b"cx-takeover-1".to_vec(),
                record: codex_rec,
                session_key: Some(std::sync::Arc::new(SessionKey {
                    scope: codex_scope.clone(),
                    id: "codex-takeover-2".into(),
                })),
            }],
            events: Vec::new(),
            observations: vec![SessionObservationRow {
                key: SessionKey {
                    scope: codex_scope.clone(),
                    id: "codex-takeover-2".into(),
                },
                workspace: Workspace::from_path(Some(r"D:\Work\Alpha")),
                title: None,
                created_at: None,
                updated_at: Some(1_797_300_005_000),
                archived: false,
                from_state: false,
                relation: dm_core::SessionRelation::default(),
            }],
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;

    // 5. Sync host links via OMP handle redirection.
    let omp_handles =
        desktop_host::load_omp_acp_handles_from_dirs(&[omp_agent.path().to_path_buf()]);
    let links = desktop_host::scan_state_dir(host_state.path(), &omp_handles)?;
    assert!(writer.sync_desktop_host_links(&links)?);
    // Second sync with identical links is a no-op.
    assert!(!writer.sync_desktop_host_links(&links)?);

    let pricing = PriceSettings::default();
    let page = reader.list_sessions(
        &SessionListFilter {
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    // 3 native sessions (Antigravity + OMP + Codex takeover) + 1 host_only Codex = 4 (ZERO OMP duplicate!)
    assert_eq!(page.total, 4);

    let ag_item = page
        .items
        .iter()
        .find(|i| i.tool == Tool::Antigravity)
        .expect("antigravity item");
    assert_eq!(
        ag_item.session.title.as_deref(),
        Some("System Test Request")
    );
    assert_eq!(ag_item.session.workspace.name, "Alpha");
    assert!(ag_item.host_linked);
    assert!(!ag_item.host_only);
    assert!(ag_item.takeover_linked);
    // Strict zero metering import from host `usage`!
    assert_eq!(ag_item.tokens.total(), 0);
    assert_eq!(ag_item.requests, 0);

    let omp_item = page
        .items
        .iter()
        .find(|i| i.tool == Tool::Omp)
        .expect("omp item");
    assert_eq!(omp_item.session.key.id, "omp-native-1");
    assert_eq!(omp_item.session.title.as_deref(), Some("OMP Refactor"));
    assert!(omp_item.host_linked);
    assert!(!omp_item.host_only);

    let codex_takeover = page
        .items
        .iter()
        .find(|i| i.session.key.id == "codex-takeover-2")
        .expect("codex takeover item");
    assert!(codex_takeover.takeover_linked);
    assert_eq!(codex_takeover.tokens.total(), 3_020); // strictly native usage only

    let host_only = page
        .items
        .iter()
        .find(|i| i.session.key.id == "codex-host-only-1")
        .expect("host-only item");
    assert!(host_only.host_only);
    assert_eq!(host_only.tokens.total(), 0);
    assert_eq!(host_only.requests, 0);

    // Search by host title hits the native Antigravity session whose native title was a bare UUID!
    let searched = reader.list_sessions(
        &SessionListFilter {
            search: Some("System Test"),
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(searched.items.len(), 2); // Antigravity + linked Codex takeover share the host title

    // Both native sessions resolve the unified WAL preview, skipping `thought` and `turn_end`.
    let target_ag = reader
        .resolve_desktop_host_preview_target(
            Tool::Antigravity,
            "5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a",
            Some(&ag_scope),
        )?
        .expect("ag target");
    let target_cx = reader
        .resolve_desktop_host_preview_target(Tool::Codex, "codex-takeover-2", Some(&codex_scope))?
        .expect("codex target");
    assert_eq!(target_ag.host_session_id, target_cx.host_session_id);

    let preview = desktop_host::read_thread_preview(&target_ag, 2, None)?.expect("preview");
    assert_eq!(preview.total_messages, 4); // user, agent, takeover, agent (`thought` + `turn_end` skipped)
    assert!(preview.has_more_before);
    assert_eq!(preview.start_index, 2);
    assert_eq!(preview.messages.len(), 2);
    assert!(preview.messages[0].text.contains("跨工具接管"));
    assert_eq!(preview.messages[1].text, "Continued in Codex");

    let older = desktop_host::read_thread_preview(&target_ag, 2, Some(preview.start_index))?
        .expect("older");
    assert_eq!(older.start_index, 0);
    assert!(!older.has_more_before);
    assert!(older.messages[0].text.contains("Hello host"));
    assert!(older.messages[0].text.contains("[附件 ×1]"));
    assert_eq!(older.messages[1].text, "Hi from Antigravity");

    // Device boundary isolation: WSL UNC scope must NEVER resolve a local desktop host thread.
    let wsl_scope = br"\\wsl.localhost\Ubuntu-22.04\home\demo\.gemini\antigravity";
    assert!(
        reader
            .resolve_desktop_host_preview_target(
                Tool::Antigravity,
                "5e55b2dd-2a42-49d7-bae2-fc2a7da56d1a",
                Some(wsl_scope),
            )?
            .is_none()
    );

    // Privacy check: zero message body text ever stored in `usage.sqlite3`.
    let db_bytes = std::fs::read(ledger_dir.path().join("usage.sqlite3"))?;
    assert!(!String::from_utf8_lossy(&db_bytes).contains("Hi from Antigravity"));
    assert!(!String::from_utf8_lossy(&db_bytes).contains("secret chain of thought"));

    Ok(())
}

#[test]
fn timing_patch_refreshes_daily_rollup_ttft_and_speed() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut rec = request(1_000, 100);
    rec.tool = Tool::ClaudeCode;
    rec.tokens.output = 400;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"s.jsonl", 0, 100, 1),
            rows: vec![usage_row(b"msg-1", rec)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    let before = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(before.totals.ttft_count, 0);
    assert_eq!(before.totals.speed_duration_ms, 0);

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Append(dm_core::FileContribution {
            checkpoint: file_cp(b"s.jsonl", 0, 200, 1),
            rows: Vec::new(),
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: vec![dm_core::TimingPatch {
                record_key: b"msg-1".to_vec(),
                latency_ms: Some(1_000),
                latency_approx: true,
                first_token_ms: Some(200),
                ttft_approx: true,
            }],
            is_account_cache: false,
        })],
    })?;
    let after = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(after.totals.ttft_count, 1);
    assert_eq!(after.totals.ttft_sum_ms, 200);
    assert_eq!(after.totals.speed_output, 400);
    assert_eq!(after.totals.speed_duration_ms, 800);
    Ok(())
}

#[test]
fn replace_retains_record_conflicts_so_later_removal_rescans_runner_up() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, _reader) = Writer::open(temp.path())?;
    let mut rec = request(1_000, 100);
    rec.tool = Tool::Codex;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"a.jsonl", 0, 100, 1),
                rows: vec![usage_row(b"shared-key", rec.clone())],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: file_cp(b"b.jsonl", 1, 200, 1),
                rows: vec![usage_row(b"shared-key", rec.clone())],
                events: Vec::new(),
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;

    // Winner a.jsonl is rewritten while keeping shared-key.
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"a.jsonl", 0, 300, 1),
            rows: vec![usage_row(b"shared-key", rec)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;

    // Later removing a.jsonl must still return runner-up b.jsonl for rescan.
    let outcome = writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Codex,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Remove {
            path: b"a.jsonl".to_vec(),
        }],
    })?;
    assert_eq!(
        outcome.rescan_paths,
        vec![std::path::PathBuf::from("b.jsonl")]
    );
    Ok(())
}

#[test]
fn list_sessions_reports_subsession_counts_and_filters_by_parent_session_id() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let mut parent = indexed(b"local", "parent-1");
    parent.title = Some("Main task".to_owned());
    parent.created_at = Some(1_000);
    parent.updated_at = Some(4_000);
    parent.relation = dm_core::SessionRelation {
        parent_session_id: None,
        session_origin: Some("user".to_owned()),
        thread_source: None,
    };

    let mut child1 = indexed(b"local", "child-1");
    child1.title = Some("Explore subagent".to_owned());
    child1.created_at = Some(2_000);
    child1.updated_at = Some(3_000);
    child1.relation = dm_core::SessionRelation {
        parent_session_id: Some("parent-1".to_owned()),
        session_origin: Some("subagent".to_owned()),
        thread_source: Some("thread_spawn".to_owned()),
    };

    let mut child2 = indexed(b"local", "child-2");
    child2.title = Some("Review guardian".to_owned());
    child2.created_at = Some(2_500);
    child2.updated_at = Some(2_800);
    child2.relation = dm_core::SessionRelation {
        parent_session_id: Some("parent-1".to_owned()),
        session_origin: Some("guardian".to_owned()),
        thread_source: Some("guardian_review".to_owned()),
    };

    writer.sync(
        Tool::Codex,
        &[],
        &[],
        &[parent, child1, child2],
        &checkpoint(),
    )?;

    let pricing = PriceSettings::default();
    let top_one = reader.list_sessions(
        &super::SessionListFilter {
            limit: 1,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(top_one.items.len(), 1);
    assert_eq!(top_one.items[0].session.key.id, "parent-1");
    assert_eq!(top_one.items[0].subsession_count, 2);

    let children = reader.list_sessions(
        &super::SessionListFilter {
            parent_session_id: Some("parent-1"),
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(children.total, 2);
    assert_eq!(children.items.len(), 2);
    assert!(children.items.iter().all(|c| {
        c.session.relation.parent_session_id.as_deref() == Some("parent-1")
            && c.parent_title.as_deref() == Some("Main task")
    }));
    Ok(())
}

#[test]
fn claude_same_file_append_upgrades_partial_stream_row() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let mut partial = request(1_000, 100);
    partial.tool = Tool::ClaudeCode;
    partial.tokens.output = 5;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: true,
        actions: vec![dm_core::FileAction::Replace(dm_core::FileContribution {
            checkpoint: file_cp(b"c.jsonl", 0, 100, 1),
            rows: vec![usage_row(b"msg-stream", partial.clone())],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;

    let mut complete = partial;
    complete.tokens.output = 500;
    complete.metadata.latency_ms = Some(1_000);
    complete.metadata.first_token_ms = Some(200);
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::ClaudeCode,
        parser_version: 10,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: false,
        reset: false,
        actions: vec![dm_core::FileAction::Append(dm_core::FileContribution {
            checkpoint: file_cp(b"c.jsonl", 0, 200, 1),
            rows: vec![usage_row(b"msg-stream", complete)],
            events: Vec::new(),
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;
    let usage = reader.usage(&Filter::default(), &PriceSettings::default())?;
    assert_eq!(usage.totals.tokens.output, 500);
    assert_eq!(usage.totals.ttft_sum_ms, 200);
    assert_eq!(usage.totals.speed_output, 500);
    assert_eq!(usage.totals.speed_duration_ms, 800);
    Ok(())
}

#[test]
fn list_sessions_filters_hierarchy_before_pagination() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;

    // Three newer root sessions sit ahead of any sub-agent / parent-with-subs row.
    let mut newer = Vec::new();
    for (idx, ts) in [(1, 9_000_i64), (2, 8_000), (3, 7_000)] {
        let mut root = indexed(b"local", &format!("root-new-{idx}"));
        root.title = Some(format!("Newer root {idx}"));
        root.created_at = Some(ts - 100);
        root.updated_at = Some(ts);
        root.relation = dm_core::SessionRelation {
            parent_session_id: None,
            session_origin: Some("user".to_owned()),
            thread_source: None,
        };
        newer.push(root);
    }

    let mut parent = indexed(b"local", "parent-page-2");
    parent.title = Some("Older parent with subagent".to_owned());
    parent.created_at = Some(5_000);
    parent.updated_at = Some(6_000);
    parent.relation = dm_core::SessionRelation {
        parent_session_id: None,
        session_origin: Some("user".to_owned()),
        thread_source: None,
    };

    let mut subagent = indexed(b"local", "sub-page-2");
    subagent.title = Some("Subagent on page 2".to_owned());
    subagent.created_at = Some(4_000);
    subagent.updated_at = Some(5_000);
    subagent.relation = dm_core::SessionRelation {
        parent_session_id: Some("parent-page-2".to_owned()),
        session_origin: Some("subagent".to_owned()),
        thread_source: Some("thread_spawn".to_owned()),
    };

    let mut fork = indexed(b"local", "fork-page-2");
    fork.title = Some("Standalone fork session".to_owned());
    fork.created_at = Some(3_000);
    fork.updated_at = Some(4_000);
    fork.relation = dm_core::SessionRelation {
        parent_session_id: None,
        session_origin: Some("fork".to_owned()),
        thread_source: None,
    };

    let mut all = newer;
    all.push(parent);
    all.push(subagent);
    all.push(fork);
    writer.sync(Tool::Codex, &[], &[], &all, &checkpoint())?;

    let pricing = PriceSettings::default();

    // Unfiltered page 1 (limit=2) only contains newer roots; matching sub-sessions are past page 1.
    let page1_all = reader.list_sessions(
        &super::SessionListFilter {
            limit: 2,
            offset: 0,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(page1_all.total, 6);
    assert_eq!(page1_all.items[0].session.key.id, "root-new-1");
    assert_eq!(page1_all.items[1].session.key.id, "root-new-2");

    // SubOnly must filter BEFORE pagination so page 1 returns the subagent & fork with exact total=2.
    let sub_page1 = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::SubOnly),
            limit: 2,
            offset: 0,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(sub_page1.total, 2);
    assert_eq!(sub_page1.tool_counts.get("codex").copied(), Some(2));
    assert_eq!(sub_page1.items.len(), 2);
    assert_eq!(sub_page1.items[0].session.key.id, "sub-page-2");
    assert_eq!(sub_page1.items[1].session.key.id, "fork-page-2");

    // Second page slice of SubOnly (limit=1, offset=1) returns fork-page-2 with exact total=2.
    let sub_page2 = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::SubOnly),
            limit: 1,
            offset: 1,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(sub_page2.total, 2);
    assert_eq!(sub_page2.items.len(), 1);
    assert_eq!(sub_page2.items[0].session.key.id, "fork-page-2");

    // WithSubs must filter BEFORE pagination and surface parent-page-2 right on page 1 with total=1.
    let with_subs = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::WithSubs),
            limit: 2,
            offset: 0,
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(with_subs.total, 1);
    assert_eq!(with_subs.tool_counts.get("codex").copied(), Some(1));
    assert_eq!(with_subs.items.len(), 1);
    assert_eq!(with_subs.items[0].session.key.id, "parent-page-2");
    assert_eq!(with_subs.items[0].subsession_count, 1);

    Ok(())
}

fn make_codex_link(
    host_session_id: &str,
    acp_session_id: &str,
    parent_host_session_id: Option<&str>,
    origin: &str,
    updated_at: i64,
) -> crate::HostSessionLink {
    crate::HostSessionLink {
        host_instance_id: "kettu".to_owned(),
        host_session_id: host_session_id.to_owned(),
        agent_id: "codex".to_owned(),
        tool: Tool::Codex,
        acp_session_id: acp_session_id.to_owned(),
        parent_host_session_id: parent_host_session_id.map(ToOwned::to_owned),
        title: Some(host_session_id.to_owned()),
        project_path: None,
        origin: Some(origin.to_owned()),
        model: None,
        created_at: Some(1_000),
        updated_at: Some(updated_at),
        takeover_linked: false,
        archived: false,
    }
}

#[test]
fn hierarchy_filters_exclude_self_links_cross_tool_and_wsl_host_links() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let wsl_scope = br"\\wsl.localhost\Ubuntu-22.04\home\dora\.codex";

    let mut local_parent = indexed(b"local", "shared-id");
    local_parent.updated_at = Some(5_000);
    // Self-referential parent must not count as its own child.
    local_parent.relation.parent_session_id = Some("shared-id".to_owned());

    let mut other_tool_child = indexed(b"local", "other-tool-child");
    other_tool_child.updated_at = Some(4_000);
    other_tool_child.relation.parent_session_id = Some("shared-id".to_owned());

    let mut wsl_same_id = indexed(wsl_scope, "shared-id");
    wsl_same_id.updated_at = Some(3_000);

    let mut wsl_child = indexed(wsl_scope, "wsl-child");
    wsl_child.updated_at = Some(2_500);
    wsl_child.relation.parent_session_id = Some("shared-id".to_owned());

    writer.sync(
        Tool::Codex,
        &[],
        &[],
        &[local_parent, wsl_same_id, wsl_child],
        &checkpoint(),
    )?;
    writer.sync(
        Tool::ClaudeCode,
        &[],
        &[],
        &[other_tool_child],
        &checkpoint(),
    )?;

    // Attach a desktop host link targeting `codex` / `shared-id` with a host child.
    writer.sync_desktop_host_links(&[
        make_codex_link("h-parent", "shared-id", None, "user", 5_000),
        make_codex_link(
            "h-child",
            "host-child-1",
            Some("h-parent"),
            "subagent",
            4_500,
        ),
    ])?;

    let pricing = PriceSettings::default();
    let self_children = reader.list_sessions(
        &super::SessionListFilter {
            tool: Some(Tool::Codex),
            parent_session_id: Some("shared-id"),
            excluded_distros: &["Ubuntu-22.04".to_owned()],
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    assert!(
        self_children
            .items
            .iter()
            .all(|i| i.session.key.id != "shared-id"
                && i.tool == Tool::Codex
                && i.session.key.id != "wsl-child")
    );

    let with_subs = reader.list_sessions(
        &super::SessionListFilter {
            tool: Some(Tool::Codex),
            hierarchy: Some(super::SessionHierarchyFilter::WithSubs),
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    let wsl_row = with_subs
        .items
        .iter()
        .find(|i| i.session.key.scope == wsl_scope)
        .expect("wsl parent has its own wsl child");
    assert_eq!(wsl_row.subsession_count, 1);

    // Excluding Ubuntu-22.04 hides wsl-child from counts and drops the WSL parent row.
    let excluded = reader.list_sessions(
        &super::SessionListFilter {
            tool: Some(Tool::Codex),
            hierarchy: Some(super::SessionHierarchyFilter::WithSubs),
            excluded_distros: &["Ubuntu-22.04".to_owned()],
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    assert!(
        excluded
            .items
            .iter()
            .all(|i| i.session.key.scope != wsl_scope)
    );
    let local_row = excluded
        .items
        .iter()
        .find(|i| i.session.key.scope == b"local")
        .expect("local parent has host child");
    assert_eq!(local_row.subsession_count, 1);
    Ok(())
}

#[expect(clippy::too_many_arguments, reason = "concise test fixture builder")]
fn make_host_link(
    instance: &str,
    host_id: &str,
    tool: Tool,
    acp_id: &str,
    parent_host_id: Option<&str>,
    title: &str,
    origin: &str,
    updated_at: i64,
) -> crate::HostSessionLink {
    crate::HostSessionLink {
        host_instance_id: instance.to_owned(),
        host_session_id: host_id.to_owned(),
        agent_id: tool.id().to_owned(),
        tool,
        acp_session_id: acp_id.to_owned(),
        parent_host_session_id: parent_host_id.map(ToOwned::to_owned),
        title: Some(title.to_owned()),
        project_path: None,
        origin: Some(origin.to_owned()),
        model: None,
        created_at: Some(1_000),
        updated_at: Some(updated_at),
        takeover_linked: false,
        archived: false,
    }
}

fn seed_cross_tool_host_fixture(writer: &mut Writer) -> Result<()> {
    let mut parent = indexed(b"local", "agy-parent");
    parent.title = Some("Main Host Task".to_owned());
    parent.updated_at = Some(9_000);
    let mut agy_child = indexed(b"local", "agy-child");
    agy_child.title = Some("Carbon Design".to_owned());
    agy_child.updated_at = Some(8_500);
    let mut agy_grandchild = indexed(b"local", "agy-grandchild");
    agy_grandchild.title = Some("Visual Auditor".to_owned());
    agy_grandchild.updated_at = Some(8_200);
    let mut omp_child = indexed(b"local", "omp-child");
    omp_child.title = Some("Kimi Design Review".to_owned());
    omp_child.updated_at = Some(8_800);

    writer.sync(
        Tool::Antigravity,
        &[],
        &[],
        &[parent, agy_child, agy_grandchild],
        &checkpoint(),
    )?;
    writer.sync(Tool::Omp, &[], &[], &[omp_child], &checkpoint())?;
    writer.sync_desktop_host_links(&[
        make_host_link(
            "host-a",
            "h-root",
            Tool::Antigravity,
            "agy-parent",
            None,
            "Main Host Task",
            "user",
            9_000,
        ),
        make_host_link(
            "host-a",
            "h-child-agy",
            Tool::Antigravity,
            "agy-child",
            Some("h-root"),
            "Carbon Design",
            "subsession",
            8_500,
        ),
        make_host_link(
            "host-a",
            "h-grand-agy",
            Tool::Antigravity,
            "agy-grandchild",
            Some("h-child-agy"),
            "Visual Auditor",
            "subagent",
            8_200,
        ),
        make_host_link(
            "host-a",
            "h-child-omp",
            Tool::Omp,
            "omp-child",
            Some("h-root"),
            "Kimi Design Review",
            "subsession",
            8_800,
        ),
        // Same host_session_id in a different host instance must not collide.
        make_host_link(
            "host-b",
            "h-root",
            Tool::Codex,
            "other-host-root",
            None,
            "Other Host Root",
            "user",
            7_000,
        ),
    ])?;
    Ok(())
}

#[test]
fn cross_tool_host_link_parent_child_counts_titles_and_with_subs() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    seed_cross_tool_host_fixture(&mut writer)?;

    let pricing = PriceSettings::default();
    let with_subs = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::WithSubs),
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    let root_row = with_subs
        .items
        .iter()
        .find(|i| i.session.key.id == "agy-parent")
        .expect("antigravity root should match WithSubs");
    assert_eq!(root_row.subsession_count, 2);
    let child_row = with_subs
        .items
        .iter()
        .find(|i| i.session.key.id == "agy-child")
        .expect("antigravity child has grandchild");
    assert_eq!(child_row.subsession_count, 1);

    let children = reader.list_sessions(
        &super::SessionListFilter {
            parent_session_id: Some("agy-parent"),
            limit: 20,
            ..Default::default()
        },
        &pricing,
    )?;
    let child_ids: Vec<_> = children
        .items
        .iter()
        .map(|i| (i.tool, i.session.key.id.as_str()))
        .collect();
    assert!(child_ids.contains(&(Tool::Antigravity, "agy-child")));
    assert!(child_ids.contains(&(Tool::Omp, "omp-child")));
    let omp_row = children
        .items
        .iter()
        .find(|i| i.session.key.id == "omp-child")
        .expect("omp cross-tool child present");
    assert_eq!(omp_row.parent_tool.as_deref(), Some("antigravity"));
    assert_eq!(omp_row.parent_title.as_deref(), Some("Main Host Task"));
    Ok(())
}

#[test]
fn v17_to_v18_migration_backfills_tool_instances_rollups_and_sessions() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = Connection::open(temp.path().join("usage.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    for sql in &MIGRATIONS[..17] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "application_id", APPLICATION_ID)?;
    db.pragma_update(None, "user_version", 17)?;
    let native_path = br"/home/u/.gemini/antigravity-cli/a.db";
    let sandbox_path = br"/home/u/.kettu/agents/antigravity~agent/.gemini/antigravity-cli/b.db";
    let native_scope = br"/home/u/.gemini/antigravity-cli";
    let sandbox_scope = br"/home/u/.kettu/agents/antigravity~agent/.gemini/antigravity-cli";
    db.execute(
        "INSERT INTO source_files (file_id, tool, path, priority, mtime_ns, size, deps_hash, format)
         VALUES (1, 'antigravity', ?1, 0, 1, 10, x'01', 1),
                (2, 'antigravity', ?2, 0, 1, 10, x'02', 1)",
        rusqlite::params![native_path.as_slice(), sandbox_path.as_slice()],
    )?;
    db.execute(
        "INSERT INTO usage_records
         (tool, time, day, workspace_key, workspace_name, model, model_display, model_resolved,
          rate_key, i, o, cr, cc, req, record_key, source_file_id, session_scope, session_id)
         VALUES
         ('antigravity', 1000, '2026-12-01', '/ws', 'ws', 'gemini-3-pro', 'Gemini', 'gemini-3-pro',
          'std', 100, 50, 0, 0, 1, x'01', 1, ?1, 's-native'),
         ('antigravity', 2000, '2026-12-01', '/ws', 'ws', 'gemini-3-pro', 'Gemini', 'gemini-3-pro',
          'std', 300, 100, 0, 0, 1, x'02', 2, ?2, 's-sandbox')",
        rusqlite::params![native_scope.as_slice(), sandbox_scope.as_slice()],
    )?;
    db.execute(
        "INSERT INTO session_index
         (tool, scope, session_id, workspace_key, workspace_name, title, created_at, updated_at, archived)
         VALUES
         ('antigravity', ?1, 's-native', '/ws', 'ws', 'Native', 1000, 1000, 0),
         ('antigravity', ?2, 's-sandbox', '/ws', 'ws', 'Sandbox', 2000, 2000, 0)",
        rusqlite::params![native_scope.as_slice(), sandbox_scope.as_slice()],
    )?;
    drop(db);

    // Pre-V18 read-only reader must keep tool_counts, filters, and items consistent on base tool.
    let pre = Reader::open(temp.path())?;
    let pricing = PriceSettings::default();
    let pre_page = pre.list_sessions(&super::SessionListFilter::default(), &pricing)?;
    assert_eq!(pre_page.tool_counts.get("antigravity").copied(), Some(2));
    assert!(
        pre_page
            .items
            .iter()
            .all(|item| item.tool_key == "antigravity")
    );
    let pre_sandbox = pre.list_sessions(
        &super::SessionListFilter {
            tool_keys: &["antigravity@kettu:antigravity~agent".to_owned()],
            ..Default::default()
        },
        &pricing,
    )?;
    assert!(pre_sandbox.items.is_empty());
    drop(pre);

    // Upgrade to V18 via Writer::open and verify backfill across usage, rollups, and sessions.
    let (_writer, reader) = Writer::open(temp.path())?;
    let usage = reader.usage(&Filter::default(), &pricing)?;
    assert_eq!(
        usage.tools.get("antigravity").map(|t| t.total_tokens),
        Some(150)
    );
    assert_eq!(
        usage
            .tools
            .get("antigravity@kettu:antigravity~agent")
            .map(|t| t.total_tokens),
        Some(400)
    );

    let filtered = reader.usage(
        &Filter {
            tool: vec!["antigravity@kettu:antigravity~agent".into()],
            ..Filter::default()
        },
        &pricing,
    )?;
    assert_eq!(filtered.totals.total_tokens, 400);

    let post_page = reader.list_sessions(&super::SessionListFilter::default(), &pricing)?;
    assert_eq!(post_page.tool_counts.get("antigravity").copied(), Some(1));
    assert_eq!(
        post_page
            .tool_counts
            .get("antigravity@kettu:antigravity~agent")
            .copied(),
        Some(1)
    );
    assert_eq!(
        reader.session_counts_for_filter(&Filter::default())?,
        BTreeMap::from([
            ("antigravity".to_owned(), 1),
            ("antigravity@kettu:antigravity~agent".to_owned(), 1),
        ])
    );
    Ok(())
}

#[test]
#[expect(
    clippy::too_many_lines,
    reason = "Covers incremental replace/append, rollup parity, event isolation, and host-only Kettu sessions"
)]
fn incremental_delta_preserves_kettu_tool_instance_rollups_events_and_host_only_sessions()
-> Result<()> {
    let temp = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(temp.path())?;
    let pricing = PriceSettings::default();

    let native_cp = file_cp(b"/home/u/.gemini/antigravity-cli/native.jsonl", 10, 1, 1);
    let sandbox_cp = file_cp(
        b"/home/u/.kettu/agents/antigravity2/.gemini/antigravity-cli/sb.jsonl",
        20,
        2,
        1,
    );

    let mut native_rec = request(1000, 100);
    native_rec.tool = Tool::Antigravity;
    let mut sandbox_rec = request(2000, 250);
    sandbox_rec.tool = Tool::Antigravity;

    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Antigravity,
        parser_version: 11,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: true,
        actions: vec![
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: native_cp,
                rows: vec![usage_row(b"n1", native_rec)],
                events: vec![
                    dm_core::ToolEvent {
                        day: "2026-12-01".into(),
                        name: "read_file".into(),
                    };
                    2
                ],
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
            dm_core::FileAction::Replace(dm_core::FileContribution {
                checkpoint: sandbox_cp.clone(),
                rows: vec![usage_row(b"s1", sandbox_rec)],
                events: vec![
                    dm_core::ToolEvent {
                        day: "2026-12-01".into(),
                        name: "run_command".into(),
                    };
                    5
                ],
                observations: Vec::new(),
                timing_patches: Vec::new(),
                is_account_cache: false,
            }),
        ],
    })?;

    // Append another row to sandbox and verify rollups + event isolation.
    let mut sandbox_rec2 = request(3000, 150);
    sandbox_rec2.tool = Tool::Antigravity;
    let mut sandbox_cp_after = sandbox_cp;
    sandbox_cp_after.size = 40;
    sandbox_cp_after.mtime_ns = 3;
    writer.apply_delta(&dm_core::SourceDelta {
        tool: Tool::Antigravity,
        parser_version: 11,
        config_hash: b"cfg".to_vec(),
        order_by_mtime: true,
        reset: false,
        actions: vec![dm_core::FileAction::Append(dm_core::FileContribution {
            checkpoint: sandbox_cp_after,
            rows: vec![usage_row(b"s2", sandbox_rec2)],
            events: vec![
                dm_core::ToolEvent {
                    day: "2026-12-01".into(),
                    name: "run_command".into(),
                };
                3
            ],
            observations: Vec::new(),
            timing_patches: Vec::new(),
            is_account_cache: false,
        })],
    })?;

    let usage = reader.usage(&Filter::default(), &pricing)?;
    assert_eq!(
        usage.tools.get("antigravity").map(|t| t.total_tokens),
        Some(120)
    );
    assert_eq!(
        usage
            .tools
            .get("antigravity@kettu:antigravity2")
            .map(|t| t.total_tokens),
        Some(440)
    );
    let sb_events = reader.event_counts(&Filter {
        tool: vec!["antigravity@kettu:antigravity2".into()],
        ..Filter::default()
    })?;
    assert_eq!(sb_events, vec![("run_command".to_owned(), 8)]);
    let native_events = reader.event_counts(&Filter {
        tool: vec!["antigravity".into()],
        ..Filter::default()
    })?;
    assert_eq!(native_events, vec![("read_file".to_owned(), 2)]);

    // Host-only session with Kettu sandbox agent_id retains its sandbox tool_key.
    writer.sync_desktop_host_links(&[crate::desktop_host::HostSessionLink {
        host_instance_id: "h1".into(),
        host_session_id: "hs1".into(),
        agent_id: "antigravity~agent".into(),
        tool: Tool::Antigravity,
        acp_session_id: "acp-sb".into(),
        parent_host_session_id: None,
        title: Some("Sandbox Host Session".into()),
        project_path: Some("/ws".into()),
        origin: None,
        model: None,
        created_at: Some(1000),
        updated_at: Some(2000),
        takeover_linked: false,
        archived: false,
    }])?;
    let host_page = reader.list_sessions(
        &super::SessionListFilter {
            tool_keys: &["antigravity@kettu:antigravity~agent".to_owned()],
            ..Default::default()
        },
        &pricing,
    )?;
    assert_eq!(host_page.items.len(), 1);
    assert_eq!(
        host_page.items[0].tool_key,
        "antigravity@kettu:antigravity~agent"
    );
    assert_eq!(
        host_page
            .tool_counts
            .get("antigravity@kettu:antigravity~agent")
            .copied(),
        Some(1)
    );
    Ok(())
}

#[test]
fn canonical_model_aliases_merge_across_usage_trends_and_filters_without_collapsing_distinct_models()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("usage.sqlite3");
    let (mut writer, reader) = Writer::open(&path)?;

    let mut legacy_neon = request(1_000, 100);
    legacy_neon.tool = Tool::Antigravity;
    legacy_neon.day = "2026-12-24".to_owned();
    legacy_neon.model = "Gemini Neon".to_owned();
    legacy_neon.model_display = "Gemini Neon".to_owned();
    legacy_neon.model_resolved = "gemini-neon".to_owned();

    let mut canonical_neon = request(2_000, 200);
    canonical_neon.tool = Tool::Antigravity;
    canonical_neon.day = "2026-12-24".to_owned();
    canonical_neon.model = "gemini-4-neon".to_owned();
    canonical_neon.model_display = "Gemini 4 Neon".to_owned();
    canonical_neon.model_resolved = "gemini-4-neon".to_owned();

    let mut legacy_carbon = request(3_000, 150);
    legacy_carbon.tool = Tool::Antigravity;
    legacy_carbon.day = "2026-12-24".to_owned();
    legacy_carbon.model = "Gemini Carbon".to_owned();
    legacy_carbon.model_display = "Gemini Carbon".to_owned();
    legacy_carbon.model_resolved = "gemini-carbon".to_owned();

    let mut gpt5 = request(4_000, 80);
    gpt5.day = "2026-12-24".to_owned();
    gpt5.model = "gpt-5".to_owned();
    gpt5.model_display = "gpt-5".to_owned();
    gpt5.model_resolved = "gpt-5".to_owned();

    let mut o3 = request(5_000, 90);
    o3.day = "2026-12-24".to_owned();
    o3.model = "o3".to_owned();
    o3.model_display = "o3".to_owned();
    o3.model_resolved = "o3".to_owned();

    writer.sync(
        Tool::Antigravity,
        &[
            usage_row(b"legacy-neon", legacy_neon),
            usage_row(b"canonical-neon", canonical_neon),
            usage_row(b"legacy-carbon", legacy_carbon),
        ],
        &[],
        &[],
        &checkpoint(),
    )?;
    writer.sync(
        Tool::Codex,
        &[usage_row(b"gpt5", gpt5), usage_row(b"o3", o3)],
        &[],
        &[],
        &checkpoint(),
    )?;

    let pricing = PriceSettings {
        fx_rate: 1.0,
        ..PriceSettings::default()
    };

    let usage = reader.usage(&Filter::default(), &pricing)?;
    // `gemini-neon` and `gemini-4-neon` merge into one `gemini-4-neon` bucket;
    // `gemini-carbon` normalizes to `gemini-4-carbon`; `gpt-5` and `o3` stay distinct.
    assert!(usage.models.contains_key("gemini-4-neon"));
    assert!(!usage.models.contains_key("gemini-neon"));
    assert_eq!(usage.models["gemini-4-neon"].requests, 2);
    assert_eq!(
        usage
            .model_meta
            .get("gemini-4-neon")
            .map(|(d, _)| d.as_str()),
        Some("Gemini 4 Neon")
    );
    assert!(usage.models.contains_key("gemini-4-carbon"));
    assert!(!usage.models.contains_key("gemini-carbon"));
    assert_eq!(usage.models["gemini-4-carbon"].unpriced_requests, 0);
    assert!(usage.models.contains_key("gpt-5"));
    assert!(usage.models.contains_key("o3"));

    // Filtering by canonical `gemini-4-neon` returns BOTH legacy `gemini-neon` and `gemini-4-neon`.
    let neon_filter = Filter {
        model: vec!["gemini-4-neon".to_owned()],
        ..Filter::default()
    };
    let page = reader.records(&neon_filter, 10, super::RecordPage::Offset(0), &pricing)?;
    assert_eq!(page.total, 2);
    assert_eq!(page.rows.len(), 2);
    assert!(
        page.rows
            .iter()
            .all(|row| row.record.model_display == "Gemini 4 Neon")
    );

    // Timed points and perf samples align with canonical grouping.
    let points = reader.timed_points(&neon_filter, &pricing)?;
    assert_eq!(points.len(), 2);
    assert!(points.iter().all(|p| p.model == "gemini-4-neon"));
    let perf = reader.perf_samples(&neon_filter, None)?;
    assert_eq!(perf.len(), 2);
    assert!(perf.iter().all(|p| p.model == "gemini-4-neon"));
    Ok(())
}

fn make_ag_host_link(
    host_session_id: &str,
    acp_session_id: &str,
    parent_host_session_id: Option<&str>,
    origin: &str,
    updated_at: i64,
) -> crate::desktop_host::HostSessionLink {
    crate::desktop_host::HostSessionLink {
        host_instance_id: "h1".into(),
        host_session_id: host_session_id.into(),
        agent_id: "antigravity".into(),
        tool: Tool::Antigravity,
        acp_session_id: acp_session_id.into(),
        parent_host_session_id: parent_host_session_id.map(str::to_owned),
        title: Some(format!("Host {acp_session_id}")),
        project_path: Some("/ws".into()),
        origin: Some(origin.into()),
        model: None,
        created_at: Some(updated_at),
        updated_at: Some(updated_at),
        takeover_linked: false,
        archived: false,
    }
}

fn indexed_with_rel(
    scope: &[u8],
    id: &str,
    updated_at: i64,
    parent: Option<&str>,
    origin: Option<&str>,
    thread_source: Option<&str>,
) -> dm_core::IndexedSession {
    let mut session = indexed(scope, id);
    session.updated_at = Some(updated_at);
    session.relation = dm_core::SessionRelation {
        parent_session_id: parent.map(str::to_owned),
        session_origin: origin.map(str::to_owned),
        thread_source: thread_source.map(str::to_owned),
    };
    session
}

#[test]
fn swarm_sessions_sub_only_includes_native_and_link_origins() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let pricing = PriceSettings::default();
    let native_scope = br"C:\Users\demo\.gemini\antigravity";

    writer.sync(
        Tool::Antigravity,
        &[],
        &[],
        &[
            indexed_with_rel(
                native_scope,
                "swarm-both",
                4_000,
                None,
                Some("swarm"),
                Some("swarm"),
            ),
            indexed_with_rel(
                native_scope,
                "swarm-thread-only",
                3_500,
                None,
                None,
                Some("swarm"),
            ),
            // Native `session_origin = swarm` with no thread_source: only `IN (..)` matches.
            indexed_with_rel(
                native_scope,
                "swarm-origin-no-thread",
                3_400,
                None,
                Some("swarm"),
                None,
            ),
            // Native row with no hierarchy signal; only its link `origin = swarm` matches.
            indexed_with_rel(native_scope, "native-link-swarm", 3_300, None, None, None),
            indexed_with_rel(native_scope, "plain-root", 3_100, None, None, None),
        ],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[
        make_ag_host_link("hs-host-swarm", "host-only-swarm", None, "swarm", 2_000),
        make_ag_host_link("hs-native-swarm", "native-link-swarm", None, "swarm", 3_300),
    ])?;

    let subs = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::SubOnly),
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    let sub_ids: Vec<&str> = subs
        .items
        .iter()
        .map(|i| i.session.key.id.as_str())
        .collect();
    for expected in [
        "swarm-both",
        "swarm-thread-only",
        "swarm-origin-no-thread",
        "native-link-swarm",
        "host-only-swarm",
    ] {
        assert!(sub_ids.contains(&expected), "missing {expected}");
    }
    assert!(!sub_ids.contains(&"plain-root"));
    Ok(())
}

#[test]
fn swarm_sessions_preserve_kettu_and_sandbox_link_parent_tool() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let pricing = PriceSettings::default();
    let native_scope = br"C:\Users\demo\.gemini\antigravity";
    let kettu_scope = br"C:\Users\demo\.kettu\agents\antigravity~agent\.gemini\antigravity-cli";

    let mut coord = indexed_with_rel(kettu_scope, "kettu-coord", 5_000, None, None, None);
    coord.title = Some("Sandbox Coordinator".into());
    let mut kettu_worker = indexed_with_rel(
        kettu_scope,
        "kettu-worker",
        4_500,
        Some("kettu-coord"),
        Some("swarm"),
        Some("swarm"),
    );
    kettu_worker.title = Some("sandbox-worker".into());
    // Native child whose parent exists only as a sandboxed host link.
    let sbx_child = indexed_with_rel(
        native_scope,
        "sbx-linked-child",
        3_200,
        Some("sbx-host-parent"),
        Some("subagent"),
        None,
    );

    writer.sync(
        Tool::Antigravity,
        &[],
        &[],
        &[coord, kettu_worker, sbx_child],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[
        make_ag_host_link("hs-sbx-child", "sbx-linked-child", None, "desktop", 3_200),
        crate::desktop_host::HostSessionLink {
            agent_id: "antigravity~agent".into(),
            ..make_ag_host_link("hs-sbx-parent", "sbx-host-parent", None, "desktop", 1_500)
        },
    ])?;

    let subs = reader.list_sessions(
        &super::SessionListFilter {
            hierarchy: Some(super::SessionHierarchyFilter::SubOnly),
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    let find = |id: &str| {
        subs.items
            .iter()
            .find(|i| i.session.key.id == id)
            .unwrap_or_else(|| panic!("{id} present"))
    };
    assert!(subs.items.iter().all(|i| i.session.key.id != "kettu-coord"));
    assert!(
        subs.items
            .iter()
            .all(|i| i.session.key.id != "sbx-host-parent")
    );

    let sbx_item = find("sbx-linked-child");
    assert!(sbx_item.host_linked);
    assert_eq!(
        sbx_item.parent_tool.as_deref(),
        Some("antigravity@kettu:antigravity~agent")
    );
    assert_eq!(
        sbx_item.parent_title.as_deref(),
        Some("Host sbx-host-parent")
    );

    let worker_item = find("kettu-worker");
    assert_eq!(worker_item.tool_key, "antigravity@kettu:antigravity~agent");
    assert_eq!(
        worker_item.parent_tool.as_deref(),
        Some("antigravity@kettu:antigravity~agent")
    );
    assert_eq!(
        worker_item.parent_title.as_deref(),
        Some("Sandbox Coordinator")
    );
    Ok(())
}

#[test]
fn host_links_preserve_native_swarm_classification() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let pricing = PriceSettings::default();
    let native_scope = br"C:\Users\demo\.gemini\antigravity";

    writer.sync(
        Tool::Antigravity,
        &[],
        &[],
        &[
            indexed_with_rel(
                native_scope,
                "swarm-origin-only",
                4_000,
                None,
                Some("swarm"),
                Some("swarm"),
            ),
            indexed_with_rel(
                native_scope,
                "swarm-thread-only",
                3_500,
                None,
                None,
                Some("swarm"),
            ),
        ],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[
        make_ag_host_link("hs-swarm-1", "swarm-origin-only", None, "desktop", 4_000),
        make_ag_host_link("hs-swarm-2", "swarm-thread-only", None, "desktop", 3_500),
    ])?;

    let page = reader.list_sessions(
        &super::SessionListFilter {
            limit: 50,
            ..Default::default()
        },
        &pricing,
    )?;
    let find = |id: &str| {
        page.items
            .iter()
            .find(|i| i.session.key.id == id)
            .unwrap_or_else(|| panic!("{id} present"))
    };

    let origin_item = find("swarm-origin-only");
    assert!(origin_item.host_linked);
    assert_eq!(
        origin_item.session.relation.session_origin.as_deref(),
        Some("swarm")
    );
    assert_eq!(
        origin_item.session.relation.thread_source.as_deref(),
        Some("swarm")
    );

    let thread_item = find("swarm-thread-only");
    assert!(thread_item.host_linked);
    assert_eq!(thread_item.session.relation.session_origin, None);
    assert_eq!(
        thread_item.session.relation.thread_source.as_deref(),
        Some("swarm")
    );
    Ok(())
}

#[test]
fn host_links_native_parent_takes_precedence_over_stale_link_parent() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (mut writer, reader) = Writer::open(dir.path())?;
    let pricing = PriceSettings::default();
    let scope = br"C:\Users\demo\.gemini\antigravity";
    let sess = |id, ts, parent, origin, src| indexed_with_rel(scope, id, ts, parent, origin, src);
    let link = |hid, id, parent, ts| make_ag_host_link(hid, id, parent, "desktop", ts);

    writer.sync(
        Tool::Antigravity,
        &[],
        &[],
        &[
            sess(
                "native-child-a",
                3_000,
                Some("native-parent-a"),
                Some("subagent"),
                Some("research"),
            ),
            sess("stale-parent-native", 2_900, None, None, None),
            sess(
                "native-child-c",
                2_800,
                Some("native-parent-c"),
                Some("subagent"),
                None,
            ),
            sess("linked-parent-ok", 2_700, None, None, None),
        ],
        &checkpoint(),
    )?;
    writer.sync_desktop_host_links(&[
        link("hs-stale-parent", "stale-parent-b", None, 1_000),
        link(
            "hs-child-a",
            "native-child-a",
            Some("hs-stale-parent"),
            3_000,
        ),
        link("hs-stale-native", "stale-parent-native", None, 2_900),
        link(
            "hs-child-c",
            "native-child-c",
            Some("hs-stale-native"),
            2_800,
        ),
        link("hs-ok-parent", "linked-parent-ok", None, 2_700),
        link(
            "hs-ok-child",
            "host-only-ok-child",
            Some("hs-ok-parent"),
            2_600,
        ),
    ])?;

    let list_with = |filter: super::SessionListFilter<'_>| reader.list_sessions(&filter, &pricing);
    let page = list_with(super::SessionListFilter {
        limit: 50,
        ..Default::default()
    })?;
    let find = |id: &str| {
        page.items
            .iter()
            .find(|i| i.session.key.id == id)
            .unwrap_or_else(|| panic!("{id} present"))
    };

    // Counts and `WithSubs` must agree with the parent filter: native parents take precedence.
    assert!(find("stale-parent-b").host_only);
    assert_eq!(find("stale-parent-b").subsession_count, 0);
    assert_eq!(find("stale-parent-native").subsession_count, 0);
    assert_eq!(find("linked-parent-ok").subsession_count, 1);

    for stale_parent in ["stale-parent-b", "stale-parent-native"] {
        let children = list_with(super::SessionListFilter {
            parent_session_id: Some(stale_parent),
            limit: 50,
            ..Default::default()
        })?;
        assert!(children.items.is_empty(), "{stale_parent} had children");
    }

    let with_subs = list_with(super::SessionListFilter {
        hierarchy: Some(super::SessionHierarchyFilter::WithSubs),
        limit: 50,
        ..Default::default()
    })?;
    let with_subs_ids: Vec<&str> = with_subs
        .items
        .iter()
        .map(|i| i.session.key.id.as_str())
        .collect();
    assert!(!with_subs_ids.contains(&"stale-parent-b"));
    assert!(!with_subs_ids.contains(&"stale-parent-native"));
    assert!(with_subs_ids.contains(&"linked-parent-ok"));
    assert_eq!(with_subs.total, with_subs.items.len());

    let native_children = list_with(super::SessionListFilter {
        parent_session_id: Some("native-parent-a"),
        limit: 50,
        ..Default::default()
    })?;
    assert_eq!(native_children.items.len(), 1);
    assert_eq!(native_children.items[0].session.key.id, "native-child-a");
    Ok(())
}

#[test]
fn desktop_host_custom_title_overrides_default_title() -> Result<()> {
    let host_state = tempfile::tempdir()?;
    std::fs::write(
        host_state.path().join("sessions.json"),
        serde_json::json!({
            "version": 1,
            "sessions": [
                {
                    "id": "host-renamed",
                    "agentId": "antigravity",
                    "acpSessionId": "c5b4ccf9-e9cb-427e-afd4-737e2739c87c",
                    "title": "实验（副本）",
                    "customTitle": "  实验问询  ",
                    "updatedAt": 1_798_507_521_897_i64
                },
                {
                    "id": "host-blank-custom",
                    "agentId": "antigravity",
                    "acpSessionId": "11111111-2222-3333-4444-555555555555",
                    "title": "保留原标题",
                    "customTitle": "   ",
                    "updatedAt": 1_798_507_521_898_i64
                },
                {
                    "id": "host-uuid-custom",
                    "agentId": "antigravity",
                    "acpSessionId": "22222222-3333-4444-5555-666666666666",
                    "title": "UUID回退原标题",
                    "customTitle": "22222222-3333-4444-5555-666666666666",
                    "updatedAt": 1_798_507_521_899_i64
                }
            ]
        })
        .to_string(),
    )?;

    let links =
        crate::desktop_host::scan_state_dir(host_state.path(), &std::collections::HashMap::new())?;
    let title_of = |acp_id: &str| {
        links
            .iter()
            .find(|l| l.acp_session_id == acp_id)
            .and_then(|l| l.title.as_deref())
    };
    assert_eq!(
        title_of("c5b4ccf9-e9cb-427e-afd4-737e2739c87c"),
        Some("实验问询")
    );
    assert_eq!(
        title_of("11111111-2222-3333-4444-555555555555"),
        Some("保留原标题")
    );
    assert_eq!(
        title_of("22222222-3333-4444-5555-666666666666"),
        Some("UUID回退原标题")
    );
    Ok(())
}
