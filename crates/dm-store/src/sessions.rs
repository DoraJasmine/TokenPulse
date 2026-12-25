use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;

use anyhow::{Result, ensure};
use dm_core::{
    IndexedSession, PriceSettings, Pricer, Record, RecordMetadata, SessionKey,
    SessionObservationRow, Tokens, Tool, Workspace,
};
use rusqlite::types::{ToSqlOutput, Value, ValueRef};
use rusqlite::{OptionalExtension, Transaction, params, params_from_iter};

use super::{Reader, delete_absent, delta};

mod aliases;
mod host_links;

pub(super) use host_links::sync_links as sync_desktop_host_links;
pub(super) use host_links::{SESSION_LINKS_ARCHIVED_V14, SESSION_LINKS_V11};

pub(super) const SESSION_IDENTITIES_V10: &str = "
CREATE TABLE IF NOT EXISTS session_aliases (
    tool TEXT NOT NULL,
    alias_scope BLOB NOT NULL,
    session_id TEXT NOT NULL,
    canonical_scope BLOB NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (tool, alias_scope, session_id)
);
CREATE INDEX IF NOT EXISTS idx_alias_identity ON session_aliases(tool,session_id);
CREATE INDEX IF NOT EXISTS idx_ag_observation_id ON session_observations(session_id,scope)
    WHERE tool = 'antigravity';
CREATE INDEX IF NOT EXISTS idx_ag_usage_id ON usage_records(session_id,session_scope)
    WHERE tool = 'antigravity' AND session_scope IS NOT NULL;
ALTER TABLE session_observations ADD COLUMN parent_session_id TEXT;
ALTER TABLE session_observations ADD COLUMN session_origin TEXT;
ALTER TABLE session_observations ADD COLUMN thread_source TEXT;
ALTER TABLE session_index ADD COLUMN parent_session_id TEXT;
ALTER TABLE session_index ADD COLUMN session_origin TEXT;
ALTER TABLE session_index ADD COLUMN thread_source TEXT;
CREATE VIEW IF NOT EXISTS visible_sessions AS
    SELECT s.* FROM session_index s WHERE NOT EXISTS (
        SELECT 1 FROM session_aliases a
        WHERE a.tool=s.tool AND a.alias_scope=s.scope AND a.session_id=s.session_id
    );";

const UPSERT: &str = "INSERT INTO session_index
    (tool,scope,session_id,workspace_key,workspace_name,title,created_at,updated_at,archived,
     parent_session_id,session_origin,thread_source,tool_instance)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tool,scope,session_id) DO UPDATE SET
        (workspace_key,workspace_name,title,created_at,updated_at,archived,
         parent_session_id,session_origin,thread_source,tool_instance) =
        (excluded.workspace_key,excluded.workspace_name,excluded.title,excluded.created_at,
         excluded.updated_at,excluded.archived,excluded.parent_session_id,
         excluded.session_origin,excluded.thread_source,excluded.tool_instance)
    WHERE (workspace_key,workspace_name,title,created_at,updated_at,archived,
           parent_session_id,session_origin,thread_source,tool_instance) IS NOT
        (excluded.workspace_key,excluded.workspace_name,excluded.title,excluded.created_at,
         excluded.updated_at,excluded.archived,excluded.parent_session_id,
         excluded.session_origin,excluded.thread_source,excluded.tool_instance)";

fn scope_tool_instance(scope: &[u8]) -> &str {
    std::str::from_utf8(scope)
        .ok()
        .and_then(dm_core::kettu_slug_from_path)
        .unwrap_or("")
}

pub(super) fn has_tool_instance_column(connection: &rusqlite::Connection) -> bool {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_index') WHERE name = 'tool_instance')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .unwrap_or(false)
}

pub(super) const MIGRATION: &str = "
ALTER TABLE usage_records ADD COLUMN session_scope BLOB;
ALTER TABLE usage_records ADD COLUMN session_id TEXT;
CREATE INDEX idx_usage_session_identity ON usage_records(tool,session_scope,session_id)
    WHERE session_id IS NOT NULL;
CREATE TABLE session_index (
    tool TEXT NOT NULL,
    scope BLOB NOT NULL,
    session_id TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    workspace_name TEXT NOT NULL,
    title TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    archived INTEGER NOT NULL,
    PRIMARY KEY (tool,scope,session_id)
);
DELETE FROM scan_state WHERE tool IN ('codex', 'kimi-code');";

/// A session with the usage attributable to that exact source identity.
#[derive(Debug, PartialEq, Eq)]
pub struct SessionUsage {
    pub session: IndexedSession,
    pub tokens: Tokens,
    pub requests: i64,
}

/// Hierarchy filter for browsing parent vs sub-session/sub-agent rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionHierarchyFilter {
    /// Only sessions that have at least one child sub-session/sub-agent.
    WithSubs,
    /// Only sub-sessions / sub-agents / review threads / forks.
    SubOnly,
}

/// Filter parameters for browsing indexed sessions across all tools.
#[derive(Debug, Default)]
pub struct SessionListFilter<'a> {
    pub tool: Option<Tool>,
    pub tools: &'a [Tool],
    pub tool_keys: &'a [String],
    pub excluded_distros: &'a [String],
    pub workspace: Option<&'a str>,
    pub parent_session_id: Option<&'a str>,
    pub hierarchy: Option<SessionHierarchyFilter>,
    pub archived: Option<bool>,
    pub search: Option<&'a str>,
    pub sort_by: Option<&'a str>,
    pub order: Option<&'a str>,
    pub limit: usize,
    pub offset: usize,
}

impl SessionListFilter<'_> {
    fn includes_tool(&self, id: &str) -> bool {
        if !self.tool_keys.is_empty() {
            return self.tool_keys.iter().any(|key| key == id);
        }
        if self.tools.is_empty() {
            self.tool.is_none_or(|tool| tool.id() == id)
        } else {
            self.tools.iter().any(|tool| tool.id() == id)
        }
    }
}

/// A paginated session row with exact usage totals and query-time cost.
#[derive(Debug)]
pub struct SessionListItem {
    pub tool: Tool,
    pub tool_key: String,
    pub session: IndexedSession,
    pub tokens: Tokens,
    pub requests: i64,
    pub cost_cny: f64,
    /// Requests whose model has no price. Their cost is not in `cost_cny`.
    pub unpriced_requests: i64,
    pub primary_model: Option<String>,
    pub host_linked: bool,
    pub host_only: bool,
    pub host_session_id: Option<String>,
    pub takeover_linked: bool,
    pub subsession_count: usize,
    pub parent_title: Option<String>,
    pub parent_tool: Option<String>,
}

/// Paginated session index result.
#[derive(Debug)]
pub struct SessionListPage {
    pub items: Vec<SessionListItem>,
    pub total: usize,
    pub tool_counts: BTreeMap<String, usize>,
}

pub(super) fn sync(tx: &Transaction<'_>, tool: &str, sessions: &[IndexedSession]) -> Result<()> {
    let retained: BTreeSet<_> = sessions
        .iter()
        .map(|row| (row.key.scope.as_slice(), row.key.id.as_str()))
        .collect();
    ensure!(
        retained.len() == sessions.len(),
        "duplicate session identity for {tool}"
    );
    tx.execute("DELETE FROM session_aliases WHERE tool = ?", [tool])?;
    if !sessions.is_empty() {
        let mut upsert = tx.prepare_cached(UPSERT)?;
        for row in sessions {
            upsert.execute(params![
                tool,
                row.key.scope,
                row.key.id,
                row.workspace.key,
                row.workspace.name,
                row.title,
                row.created_at,
                row.updated_at,
                row.archived,
                row.relation.parent_session_id,
                row.relation.session_origin,
                row.relation.thread_source,
                scope_tool_instance(&row.key.scope),
            ])?;
        }
    }
    delete_absent(
        tx,
        tool,
        "SELECT rowid, scope, session_id FROM session_index WHERE tool = ?",
        "DELETE FROM session_index WHERE rowid = ?",
        |row| Ok(retained.contains(&(row.get_ref(1)?.as_blob()?, row.get_ref(2)?.as_str()?))),
    )?;
    Ok(())
}

pub(super) fn merge_dirty(
    tx: &Transaction<'_>,
    tool: &str,
    dirty_sessions: &mut BTreeSet<(Vec<u8>, String)>,
) -> rusqlite::Result<()> {
    if dirty_sessions.is_empty() {
        return Ok(());
    }
    let aliases::RefreshOutcome {
        mirrors,
        prior_canonicals,
    } = if tool == Tool::Antigravity.id() {
        aliases::refresh_antigravity(tx, dirty_sessions)?
    } else {
        aliases::RefreshOutcome::default()
    };
    dirty_sessions.extend(prior_canonicals);
    dirty_sessions.extend(mirrors.keys().cloned());
    let affected = dirty_sessions.clone();
    let mut select = tx.prepare_cached(
        "SELECT workspace_key, workspace_name, title, created_at, updated_at, archived, from_state,
                parent_session_id,session_origin,thread_source
         FROM session_observations
         WHERE tool = ?1 AND scope = ?2 AND session_id = ?3
         ORDER BY source_file_id",
    )?;
    let mut upsert = tx.prepare_cached(UPSERT)?;
    let mut delete = tx.prepare_cached(
        "DELETE FROM session_index WHERE tool = ?1 AND scope = ?2 AND session_id = ?3",
    )?;
    let mut load = |scope: &Vec<u8>, session_id: &String| {
        let observations: Vec<SessionObservationRow> = select
            .query_map(params![tool, scope, session_id], |row| {
                Ok(SessionObservationRow {
                    key: SessionKey {
                        scope: scope.clone(),
                        id: session_id.clone(),
                    },
                    workspace: Workspace {
                        key: row.get(0)?,
                        name: row.get(1)?,
                    },
                    title: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    archived: row.get(5)?,
                    from_state: row.get(6)?,
                    relation: read_relation(row, 7)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok::<_, rusqlite::Error>(delta::merge_observations(observations))
    };
    for key @ (scope, session_id) in &affected {
        let mut merged = load(scope, session_id)?;
        if let Some(alias) = mirrors.get(key)
            && let Some(mut fallback) = load(alias, session_id)?
        {
            if let Some(primary) = &mut merged {
                if primary.workspace.key == "__unknown__" {
                    primary.workspace = fallback.workspace;
                }
                primary.title = primary.title.take().or(fallback.title);
                primary.updated_at = primary.updated_at.or(fallback.updated_at);
            } else {
                // A linked usage row alone can establish the canonical identity.
                fallback.key.scope.clone_from(scope);
                merged = Some(fallback);
            }
        }
        if let Some(merged) = merged {
            upsert.execute(params![
                tool,
                merged.key.scope,
                merged.key.id,
                merged.workspace.key,
                merged.workspace.name,
                merged.title,
                merged.created_at,
                merged.updated_at,
                merged.archived,
                merged.relation.parent_session_id,
                merged.relation.session_origin,
                merged.relation.thread_source,
                scope_tool_instance(&merged.key.scope),
            ])?;
        } else {
            delete.execute(params![tool, scope, session_id])?;
        }
    }
    Ok(())
}

fn read_relation(
    row: &rusqlite::Row<'_>,
    start: usize,
) -> rusqlite::Result<dm_core::SessionRelation> {
    Ok(dm_core::SessionRelation {
        parent_session_id: row.get(start)?,
        session_origin: row.get(start + 1)?,
        thread_source: row.get(start + 2)?,
    })
}

pub(super) fn backfill_aliases(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let mut canonical = aliases::backfill_antigravity(tx)?;
    if !canonical.is_empty() {
        merge_dirty(tx, Tool::Antigravity.id(), &mut canonical)?;
    }
    Ok(())
}

// Older read-only ledgers cannot install the view or add relation columns.
pub(super) fn session_table(connection: &rusqlite::Connection) -> rusqlite::Result<&'static str> {
    Ok(if connection.table_exists(None, "session_aliases")? {
        "visible_sessions"
    } else {
        "(SELECT *, NULL AS parent_session_id, NULL AS session_origin, NULL AS thread_source FROM session_index)"
    })
}

impl Reader {
    /// Resolve a previous source identity without guessing across tools or scopes.
    ///
    /// # Errors
    /// Returns a database error if the alias lookup fails.
    pub fn resolve_session_alias(
        &self,
        tool: Tool,
        session_id: &str,
        scope: &[u8],
    ) -> Result<Option<Vec<u8>>> {
        let connection = self.connection()?;
        if !connection.table_exists(None, "session_aliases")? {
            return Ok(None);
        }
        Ok(connection.query_row(
            "SELECT canonical_scope FROM session_aliases WHERE tool=? AND alias_scope=? AND session_id=?",
            params![tool.id(),scope,session_id], |row| row.get(0)
        ).optional()?)
    }

    /// List indexed sessions with exact usage totals, including sessions without usage.
    /// An older, read-only database without a session index yields an empty list.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the index or usage cannot be queried.
    pub fn sessions(&self, tool: Tool) -> Result<Vec<SessionUsage>> {
        let connection = self.connection()?;
        if !connection.table_exists(None, "session_index")? {
            return Ok(Vec::new());
        }
        let table = session_table(&connection)?;
        let mut select = connection.prepare(&format!(
            "SELECT s.scope,s.session_id,s.workspace_key,s.workspace_name,s.title,s.created_at,
                    s.updated_at,s.archived,COALESCE(SUM(u.i),0),COALESCE(SUM(u.o),0),
                    COALESCE(SUM(u.cr),0),COALESCE(SUM(u.cc),0),COALESCE(SUM(u.req),0),
                    s.parent_session_id,s.session_origin,s.thread_source
             FROM {table} s
             LEFT JOIN usage_records u ON u.tool = s.tool AND u.session_scope = s.scope
                AND u.session_id = s.session_id
             WHERE s.tool = ?
             GROUP BY s.scope,s.session_id
             ORDER BY COALESCE(s.updated_at,s.created_at) DESC,s.scope,s.session_id",
        ))?;
        let rows = select
            .query_map([tool.id()], |row| {
                Ok(SessionUsage {
                    session: IndexedSession {
                        key: SessionKey {
                            scope: row.get(0)?,
                            id: row.get(1)?,
                        },
                        workspace: Workspace {
                            key: row.get(2)?,
                            name: row.get(3)?,
                        },
                        title: row.get(4)?,
                        created_at: row.get(5)?,
                        updated_at: row.get(6)?,
                        archived: row.get(7)?,
                        relation: read_relation(row, 13)?,
                    },
                    tokens: Tokens {
                        input_other: row.get(8)?,
                        output: row.get(9)?,
                        input_cache_read: row.get(10)?,
                        input_cache_creation: row.get(11)?,
                    },
                    requests: row.get(12)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    /// List paginated indexed sessions across tools with exact usage totals and query-time cost.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if the session index or usage records cannot be queried.
    pub fn list_sessions(
        &self,
        filter: &SessionListFilter<'_>,
        pricing: &PriceSettings,
    ) -> Result<SessionListPage> {
        let mut reader = self.connection()?;
        let connection = reader.transaction()?;
        if !connection.table_exists(None, "session_index")? {
            return Ok(SessionListPage {
                items: Vec::new(),
                total: 0,
                tool_counts: BTreeMap::new(),
            });
        }
        let table = session_table(&connection)?;
        let has_inst = has_tool_instance_column(&connection);
        let has_links = connection.table_exists(None, "session_links")?
            && connection.query_row("SELECT EXISTS(SELECT 1 FROM session_links)", [], |row| {
                row.get::<_, bool>(0)
            })?;
        let has_link_archived = has_links && host_links::has_archived_column(&connection);
        let mut tool_counts = query_tool_counts(
            &connection,
            filter,
            table,
            has_links,
            has_link_archived,
            has_inst,
        )?;
        // The facets already apply every predicate except tool selection.
        let native_total: usize = tool_counts
            .iter()
            .filter(|(tool, _)| filter.includes_tool(tool))
            .map(|(_, count)| count)
            .sum();

        let (host_only_items, host_counts) = if has_links {
            host_links::load_host_only_items(
                &connection,
                filter,
                table,
                has_link_archived,
                has_inst,
            )?
        } else {
            (Vec::new(), BTreeMap::new())
        };
        for (tool_id, count) in host_counts {
            *tool_counts.entry(tool_id).or_default() += count;
        }
        let total = native_total.saturating_add(host_only_items.len());
        if filter.offset >= total {
            return Ok(SessionListPage {
                items: Vec::new(),
                total,
                tool_counts,
            });
        }

        let limit = filter.limit.clamp(1, 2000);
        // Even if every host-only row comes first, these native rows precede the page.
        let native_offset = filter.offset.saturating_sub(host_only_items.len());
        let skip = filter.offset - native_offset;
        let mut items = if native_offset < native_total {
            let (where_sql, bound) =
                build_session_where(filter, table, has_links, has_link_archived, has_inst);
            query_native_session_page(
                &connection,
                filter,
                &where_sql,
                &bound,
                table,
                has_inst,
                skip.saturating_add(limit),
                native_offset,
            )?
        } else {
            Vec::new()
        };
        if !host_only_items.is_empty() {
            items.extend(host_only_items);
            sort_session_items(&mut items, filter.sort_by, filter.order);
            items.drain(..skip);
            items.truncate(limit);
        }
        let mut native: Vec<_> = items.iter_mut().filter(|item| !item.host_only).collect();
        price_session_items(
            &connection,
            &mut native,
            pricing,
            filter.sort_by == Some("tokens"),
        )?;
        if has_links {
            native.retain(|item| !host_links::is_wsl_unc_scope(&item.session.key.scope));
            host_links::enrich_native_items(&connection, &mut native, has_link_archived, has_inst)?;
        }
        populate_subsession_counts(&connection, &mut items, filter, table, has_links)?;
        populate_parent_titles(&connection, &mut items, table, has_links, has_inst)?;
        Ok(SessionListPage {
            items,
            total,
            tool_counts,
        })
    }

    /// Resolve a read-only external desktop host preview target for a local session.
    ///
    /// # Errors
    ///
    /// Returns a SQLite error if querying `session_links` fails.
    pub fn resolve_desktop_host_preview_target(
        &self,
        tool: Tool,
        session_id: &str,
        scope: Option<&[u8]>,
    ) -> Result<Option<crate::desktop_host::HostPreviewTarget>> {
        let connection = self.connection()?;
        host_links::resolve_preview_target(&connection, tool, session_id, scope)
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal session page query helper"
)]
fn query_native_session_page(
    connection: &rusqlite::Connection,
    filter: &SessionListFilter<'_>,
    where_sql: &str,
    bound: &[Value],
    table: &str,
    has_tool_instance: bool,
    limit: usize,
    offset: usize,
) -> Result<Vec<SessionListItem>> {
    let pagination = [
        Value::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        Value::Integer(i64::try_from(offset).unwrap_or(i64::MAX)),
    ];
    let page_sql = session_page_sql(filter, where_sql, table, has_tool_instance);
    let mut stmt = connection.prepare_cached(&page_sql)?;
    let items: Vec<SessionListItem> = stmt
        .query_map(params_from_iter(bound.iter().chain(&pagination)), |row| {
            let tool_id: String = row.get(0)?;
            let tool = Tool::from_id(&tool_id).unwrap_or(Tool::Codex);
            let scope: Vec<u8> = row.get(1)?;
            let instance: String = row.get(12)?;
            let tool_key = if has_tool_instance {
                dm_core::format_tool_key(
                    tool,
                    if instance.is_empty() {
                        std::str::from_utf8(&scope)
                            .ok()
                            .and_then(dm_core::kettu_slug_from_path)
                    } else {
                        Some(instance.as_str())
                    },
                )
            } else {
                tool.id().to_owned()
            };
            Ok(SessionListItem {
                tool,
                tool_key,
                session: IndexedSession {
                    key: SessionKey {
                        scope,
                        id: row.get(2)?,
                    },
                    workspace: Workspace {
                        key: row.get(3)?,
                        name: row.get(4)?,
                    },
                    title: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    archived: row.get(8)?,
                    relation: read_relation(row, 9)?,
                },
                tokens: if filter.sort_by == Some("tokens") {
                    Tokens {
                        input_other: row.get(13)?,
                        output: row.get(14)?,
                        input_cache_read: row.get(15)?,
                        input_cache_creation: row.get(16)?,
                    }
                } else {
                    Tokens::default()
                },
                requests: 0,
                cost_cny: 0.0,
                unpriced_requests: 0,
                primary_model: None,
                host_linked: false,
                host_only: false,
                host_session_id: None,
                takeover_linked: false,
                subsession_count: 0,
                parent_title: None,
                parent_tool: None,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(items)
}

fn sort_session_items(items: &mut [SessionListItem], sort_by: Option<&str>, order: Option<&str>) {
    let asc = order.is_some_and(|o| o.eq_ignore_ascii_case("asc"));
    items.sort_by(|a, b| {
        let primary = match sort_by {
            Some("createdAt") => {
                let ta = a.session.created_at.or(a.session.updated_at).unwrap_or(0);
                let tb = b.session.created_at.or(b.session.updated_at).unwrap_or(0);
                ta.cmp(&tb)
            }
            Some("tokens") => a.tokens.total().cmp(&b.tokens.total()),
            _ => {
                let ta = a.session.updated_at.or(a.session.created_at).unwrap_or(0);
                let tb = b.session.updated_at.or(b.session.created_at).unwrap_or(0);
                ta.cmp(&tb)
            }
        };
        let ordered = if asc { primary } else { primary.reverse() };
        ordered
            .then_with(|| a.tool.id().cmp(b.tool.id()))
            .then_with(|| a.session.key.id.cmp(&b.session.key.id))
            .then_with(|| a.session.key.scope.cmp(&b.session.key.scope))
    });
}

fn session_page_sql(
    filter: &SessionListFilter<'_>,
    where_sql: &str,
    table: &str,
    has_tool_instance: bool,
) -> String {
    let direction = if filter.order.is_some_and(|o| o.eq_ignore_ascii_case("asc")) {
        "ASC"
    } else {
        "DESC"
    };
    let sort = match filter.sort_by {
        Some("createdAt") => "COALESCE(s.created_at,s.updated_at,0)",
        Some("tokens") => {
            "(COALESCE(SUM(u.i),0)+COALESCE(SUM(u.o),0)+COALESCE(SUM(u.cr),0)+COALESCE(SUM(u.cc),0))"
        }
        _ => "COALESCE(s.updated_at,s.created_at,0)",
    };
    let order = format!("ORDER BY {sort} {direction},s.tool,s.session_id,s.scope");
    let inst_col = if has_tool_instance {
        "COALESCE(s.tool_instance,'')"
    } else {
        "''"
    };
    let fields = format!(
        "s.tool,s.scope,s.session_id,s.workspace_key,s.workspace_name,s.title,
                  s.created_at,s.updated_at,s.archived,
                  s.parent_session_id,s.session_origin,s.thread_source,{inst_col}"
    );
    if filter.sort_by == Some("tokens") {
        return format!(
            "SELECT {fields}, COALESCE(SUM(u.i),0),COALESCE(SUM(u.o),0),
                    COALESCE(SUM(u.cr),0),COALESCE(SUM(u.cc),0)
             FROM {table} s
             LEFT JOIN usage_records u ON u.tool = s.tool AND u.session_scope = s.scope
                AND u.session_id = s.session_id {where_sql}
             GROUP BY s.tool,s.scope,s.session_id {order} LIMIT ? OFFSET ?"
        );
    }
    // Timestamp order needs no usage join. Fold the page's totals while pricing it.
    format!("SELECT {fields} FROM {table} s {where_sql} {order} LIMIT ? OFFSET ?")
}

fn query_tool_counts(
    connection: &rusqlite::Connection,
    filter: &SessionListFilter<'_>,
    table: &str,
    has_links: bool,
    has_link_archived: bool,
    has_tool_instance: bool,
) -> Result<BTreeMap<String, usize>> {
    let count_filter = SessionListFilter {
        tool: None,
        tools: &[],
        tool_keys: &[],
        excluded_distros: filter.excluded_distros,
        workspace: filter.workspace,
        parent_session_id: filter.parent_session_id,
        hierarchy: filter.hierarchy,
        archived: filter.archived,
        search: filter.search,
        sort_by: None,
        order: None,
        limit: 0,
        offset: 0,
    };
    let (tc_where, tc_bound) = build_session_where(
        &count_filter,
        table,
        has_links,
        has_link_archived,
        has_tool_instance,
    );
    let inst_expr = if has_tool_instance {
        "COALESCE(s.tool_instance, '')"
    } else {
        "''"
    };
    let tc_sql = format!(
        "SELECT s.tool, {inst_expr}, COUNT(*) FROM {table} s{tc_where} GROUP BY s.tool, {inst_expr}"
    );
    let mut tc_stmt = connection.prepare_cached(&tc_sql)?;
    let tc_rows = tc_stmt.query_map(params_from_iter(&tc_bound), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    let mut tool_counts = BTreeMap::new();
    for entry in tc_rows {
        let (t, inst, c) = entry?;
        let key = if let Some(base) = Tool::from_id(&t) {
            dm_core::format_tool_key(base, (!inst.is_empty()).then_some(inst.as_str()))
        } else {
            t
        };
        *tool_counts.entry(key).or_default() += usize::try_from(c.max(0)).unwrap_or(0);
    }
    Ok(tool_counts)
}

const NOT_WSL_SCOPE_SQL: &str = r"instr(replace(lower(CAST(s.scope AS TEXT)), '/', '\'), '\\wsl.localhost\') != 1 AND instr(replace(lower(CAST(s.scope AS TEXT)), '/', '\'), '\\wsl$\') != 1";
const NOT_WSL_V_SCOPE_SQL: &str = r"instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\'), '\\wsl.localhost\') != 1 AND instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\'), '\\wsl$\') != 1";

/// `AND NOT EXISTS (...)` guard for link row `l`: a non-WSL native child row with its own
/// `parent_session_id` takes precedence over the host link parent, mirroring the parent filter.
pub(super) fn link_native_parent_guard_sql(table: &str) -> String {
    format!(
        " AND NOT EXISTS (SELECT 1 FROM {table} v \
          WHERE v.tool = l.tool AND v.session_id = l.acp_session_id \
            AND (l.native_scope IS NULL OR l.native_scope = v.scope) \
            AND TRIM(COALESCE(v.parent_session_id, '')) != '' \
            AND {NOT_WSL_V_SCOPE_SQL})"
    )
}

fn append_excluded_distro_clauses(
    clauses: &mut Vec<String>,
    bound: &mut Vec<Value>,
    alias: &str,
    excluded_distros: &[String],
) {
    for distro in excluded_distros {
        // Scope is a BLOB. Match exact UNC path components, without LIKE wildcards.
        for host in ["wsl.localhost", "wsl$"] {
            clauses.push(format!(
                r"instr(replace(lower(CAST({alias}.scope AS TEXT)), '/', '\') || '\', ?) != 1"
            ));
            bound.push(Value::Text(format!(
                r"\\{host}\{}\",
                distro.to_ascii_lowercase()
            )));
        }
    }
}

fn with_subs_link_clause(
    filter: &SessionListFilter<'_>,
    table: &str,
    has_link_archived: bool,
) -> String {
    let mut link_extra = if let Some(archived) = filter.archived
        && has_link_archived
    {
        format!(" AND l.archived = {}", i64::from(archived))
    } else {
        String::new()
    };
    link_extra.push_str(&link_native_parent_guard_sql(table));
    format!(
        " OR ({NOT_WSL_SCOPE_SQL} AND EXISTS (SELECT 1 FROM session_links l \
          WHERE l.parent_host_session_id IS NOT NULL \
            AND TRIM(l.parent_host_session_id) != '' \
            AND l.acp_session_id != s.session_id{link_extra} \
            AND COALESCE((SELECT p.tool FROM session_links p \
                          WHERE p.host_instance_id = l.host_instance_id \
                            AND p.host_session_id = l.parent_host_session_id \
                          ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id \
                          LIMIT 1), l.tool) = s.tool \
            AND COALESCE((SELECT p.acp_session_id FROM session_links p \
                          WHERE p.host_instance_id = l.host_instance_id \
                            AND p.host_session_id = l.parent_host_session_id \
                          ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id \
                          LIMIT 1), l.parent_host_session_id) = s.session_id \
            AND (NOT EXISTS (SELECT 1 FROM session_links p \
                             WHERE p.host_instance_id = l.host_instance_id \
                               AND p.host_session_id = l.parent_host_session_id) \
                 OR EXISTS (SELECT 1 FROM session_links p \
                            WHERE p.host_instance_id = l.host_instance_id \
                              AND p.host_session_id = l.parent_host_session_id \
                              AND p.tool = s.tool \
                              AND p.acp_session_id = s.session_id \
                              AND (p.native_scope IS NULL OR p.native_scope = s.scope)))))"
    )
}

fn append_hierarchy_filters(
    clauses: &mut Vec<String>,
    bound: &mut Vec<Value>,
    filter: &SessionListFilter<'_>,
    table: &str,
    has_links: bool,
    has_link_archived: bool,
) {
    if let Some(parent_id) = filter
        .parent_session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if has_links {
            clauses.push(format!(
                "(s.session_id != ? AND (s.parent_session_id = ? OR ({NOT_WSL_SCOPE_SQL} AND (s.parent_session_id IS NULL OR TRIM(s.parent_session_id) = '') AND EXISTS (SELECT 1 FROM session_links l WHERE l.tool = s.tool AND l.acp_session_id = s.session_id AND (l.native_scope IS NULL OR l.native_scope = s.scope) AND l.parent_host_session_id IS NOT NULL AND TRIM(l.parent_host_session_id) != '' AND COALESCE((SELECT p.acp_session_id FROM session_links p WHERE p.host_instance_id = l.host_instance_id AND p.host_session_id = l.parent_host_session_id ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id LIMIT 1), l.parent_host_session_id) = ?))))"
            ));
            bound.push(Value::Text(parent_id.to_owned()));
            bound.push(Value::Text(parent_id.to_owned()));
            bound.push(Value::Text(parent_id.to_owned()));
        } else {
            clauses.push("(s.session_id != ? AND s.parent_session_id = ?)".to_owned());
            bound.push(Value::Text(parent_id.to_owned()));
            bound.push(Value::Text(parent_id.to_owned()));
        }
    }
    let Some(hierarchy) = filter.hierarchy else {
        return;
    };
    match hierarchy {
        SessionHierarchyFilter::SubOnly => {
            let mut sub_clause = String::from(
                "((s.parent_session_id IS NOT NULL AND TRIM(s.parent_session_id) != '') \
                 OR LOWER(COALESCE(s.session_origin, '')) IN ('subagent', 'swarm', 'guardian', 'fork') \
                 OR LOWER(COALESCE(s.thread_source, '')) LIKE '%subagent%' \
                 OR LOWER(COALESCE(s.thread_source, '')) LIKE '%swarm%' \
                 OR LOWER(COALESCE(s.thread_source, '')) LIKE '%guardian%' \
                 OR LOWER(COALESCE(s.thread_source, '')) LIKE '%thread_spawn%'",
            );
            if has_links {
                let _ = write!(
                    sub_clause,
                    " OR ({NOT_WSL_SCOPE_SQL} AND EXISTS (SELECT 1 FROM session_links l \
                     WHERE l.tool = s.tool AND l.acp_session_id = s.session_id \
                       AND (l.native_scope IS NULL OR l.native_scope = s.scope) \
                       AND ((l.parent_host_session_id IS NOT NULL AND TRIM(l.parent_host_session_id) != '') \
                         OR LOWER(COALESCE(l.origin, '')) IN ('subagent', 'swarm', 'guardian', 'fork'))))"
                );
            }
            sub_clause.push(')');
            clauses.push(sub_clause);
        }
        SessionHierarchyFilter::WithSubs => {
            let mut child_clauses = vec![
                "c.tool = s.tool".to_owned(),
                "c.scope = s.scope".to_owned(),
                "c.parent_session_id = s.session_id".to_owned(),
                "c.session_id != s.session_id".to_owned(),
            ];
            append_excluded_distro_clauses(&mut child_clauses, bound, "c", filter.excluded_distros);
            if let Some(archived) = filter.archived {
                if has_link_archived {
                    let link_arch = "COALESCE((SELECT cl.archived FROM session_links cl WHERE cl.tool = c.tool AND cl.acp_session_id = c.session_id AND (cl.native_scope IS NULL OR cl.native_scope = c.scope) ORDER BY cl.native_scope IS NULL, cl.updated_at DESC LIMIT 1), 0)";
                    if archived {
                        child_clauses.push(format!("(c.archived = 1 OR {link_arch} = 1)"));
                    } else {
                        child_clauses.push(format!("(c.archived = 0 AND {link_arch} = 0)"));
                    }
                } else {
                    child_clauses.push("c.archived = ?".to_owned());
                    bound.push(Value::Integer(i64::from(archived)));
                }
            }
            let mut parent_clause = format!(
                "(EXISTS (SELECT 1 FROM {table} c WHERE {})",
                child_clauses.join(" AND ")
            );
            if has_links {
                parent_clause.push_str(&with_subs_link_clause(filter, table, has_link_archived));
            }
            parent_clause.push(')');
            clauses.push(parent_clause);
        }
    }
}

pub(super) fn build_session_where(
    filter: &SessionListFilter<'_>,
    table: &str,
    has_links: bool,
    has_link_archived: bool,
    has_tool_instance: bool,
) -> (String, Vec<Value>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut bound: Vec<Value> = Vec::new();
    append_excluded_distro_clauses(&mut clauses, &mut bound, "s", filter.excluded_distros);
    if !filter.tool_keys.is_empty() {
        let mut parts = Vec::with_capacity(filter.tool_keys.len());
        for raw in filter.tool_keys {
            match dm_core::parse_tool_key(raw) {
                Some((base, Some(slug))) if has_tool_instance => {
                    parts.push("(s.tool = ? AND COALESCE(s.tool_instance, '') = ?)");
                    bound.push(Value::Text(base.id().to_owned()));
                    bound.push(Value::Text(slug.to_owned()));
                }
                Some((base, None)) if has_tool_instance => {
                    parts.push("(s.tool = ? AND COALESCE(s.tool_instance, '') = '')");
                    bound.push(Value::Text(base.id().to_owned()));
                }
                Some((base, None)) => {
                    parts.push("s.tool = ?");
                    bound.push(Value::Text(base.id().to_owned()));
                }
                Some((_, Some(_))) | None => parts.push("0"),
            }
        }
        clauses.push(format!("({})", parts.join(" OR ")));
    } else if !filter.tools.is_empty() {
        let placeholders = vec!["?"; filter.tools.len()].join(",");
        clauses.push(format!("s.tool IN ({placeholders})"));
        for tool in filter.tools {
            bound.push(Value::Text(tool.id().to_owned()));
        }
    } else if let Some(tool) = filter.tool {
        clauses.push("s.tool = ?".to_owned());
        bound.push(Value::Text(tool.id().to_owned()));
    }
    if let Some(workspace) = filter.workspace.filter(|value| !value.is_empty()) {
        clauses.push("s.workspace_key = ?".to_owned());
        bound.push(Value::Text(workspace.to_owned()));
    }
    append_hierarchy_filters(
        &mut clauses,
        &mut bound,
        filter,
        table,
        has_links,
        has_link_archived,
    );
    let not_wsl_scope = NOT_WSL_SCOPE_SQL;
    if let Some(archived) = filter.archived {
        if has_link_archived {
            let link_archived = format!(
                "COALESCE((SELECT l.archived FROM session_links l WHERE {not_wsl_scope} AND l.tool = s.tool AND l.acp_session_id = s.session_id AND (l.native_scope IS NULL OR l.native_scope = s.scope) ORDER BY l.native_scope IS NULL, l.updated_at DESC LIMIT 1), 0)"
            );
            if archived {
                clauses.push(format!("(s.archived = 1 OR {link_archived} = 1)"));
            } else {
                clauses.push(format!("(s.archived = 0 AND {link_archived} = 0)"));
            }
        } else {
            clauses.push("s.archived = ?".to_owned());
            bound.push(Value::Integer(i64::from(archived)));
        }
    }
    if let Some(search) = filter
        .search
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let pattern = format!("%{}%", search.to_lowercase());
        if has_links {
            clauses.push(format!(
                "(LOWER(COALESCE(s.title,'')) LIKE ? OR LOWER(s.session_id) LIKE ? OR LOWER(s.workspace_name) LIKE ? OR LOWER(s.workspace_key) LIKE ? OR ({not_wsl_scope} AND EXISTS (SELECT 1 FROM session_links l WHERE l.tool = s.tool AND l.acp_session_id = s.session_id AND (l.native_scope IS NULL OR l.native_scope = s.scope) AND (LOWER(COALESCE(l.title,'')) LIKE ? OR LOWER(COALESCE(l.project_path,'')) LIKE ?))))"
            ));
            for _ in 0..6 {
                bound.push(Value::Text(pattern.clone()));
            }
        } else {
            clauses.push(
                "(LOWER(COALESCE(s.title,'')) LIKE ? OR LOWER(s.session_id) LIKE ? OR LOWER(s.workspace_name) LIKE ? OR LOWER(s.workspace_key) LIKE ?)".to_owned(),
            );
            for _ in 0..4 {
                bound.push(Value::Text(pattern.clone()));
            }
        }
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    (where_sql, bound)
}

// Four parameters per item, under SQLite's historical limit of 999 parameters.
const SESSION_BATCH: usize = 240;

fn session_params<'a>(batch: &'a [&mut SessionListItem]) -> impl Iterator<Item = ToSqlOutput<'a>> {
    batch.iter().enumerate().flat_map(|(idx, item)| {
        [
            ValueRef::Integer(i64::try_from(idx).expect("bounded batch index")),
            ValueRef::Text(item.tool.id().as_bytes()),
            ValueRef::Blob(&item.session.key.scope),
            ValueRef::Text(item.session.key.id.as_bytes()),
        ]
        .map(ToSqlOutput::Borrowed)
    })
}

fn price_session_items(
    connection: &rusqlite::Connection,
    native: &mut [&mut SessionListItem],
    pricing: &PriceSettings,
    tokens_aggregated: bool,
) -> Result<()> {
    let mut pricer = Pricer::new(pricing);
    for batch in native.chunks_mut(SESSION_BATCH) {
        let values = vec!["(?,?,?,?)"; batch.len()].join(",");
        let mut stmt = connection.prepare_cached(&format!(
            "WITH page(idx,tool,scope,session_id) AS (VALUES {values})
             SELECT u.time,u.day,u.model,u.model_display,u.model_resolved,u.rate_key,
                    u.i,u.o,u.cr,u.cc,u.cs,u.cl,u.req,p.idx,u.credits
             FROM page p CROSS JOIN usage_records u
             ON u.tool = p.tool AND u.session_scope = p.scope AND u.session_id = p.session_id"
        ))?;
        let mut rows = stmt.query(params_from_iter(session_params(batch)))?;
        let mut models = vec![HashMap::<String, i64>::new(); batch.len()];
        while let Some(row) = rows.next()? {
            let idx: usize = row.get(13)?;
            let item = &mut *batch[idx];
            let model: String = row
                .get::<_, Option<String>>(2)?
                .unwrap_or_else(|| "unknown".to_owned());
            let model_display: String = row
                .get::<_, Option<String>>(3)?
                .unwrap_or_else(|| model.clone());
            let model_resolved: String = row
                .get::<_, Option<String>>(4)?
                .unwrap_or_else(|| model.clone());
            let tokens = Tokens {
                input_other: row.get(6)?,
                output: row.get(7)?,
                input_cache_read: row.get(8)?,
                input_cache_creation: row.get(9)?,
            };
            if !tokens_aggregated {
                let total = &mut item.tokens;
                total.input_other = total.input_other.saturating_add(tokens.input_other);
                total.output = total.output.saturating_add(tokens.output);
                total.input_cache_read = total
                    .input_cache_read
                    .saturating_add(tokens.input_cache_read);
                total.input_cache_creation = total
                    .input_cache_creation
                    .saturating_add(tokens.input_cache_creation);
            }
            let requests = row.get(12)?;
            item.requests = item.requests.saturating_add(requests);
            let record = Record {
                tool: item.tool,
                time: row.get(0)?,
                day: row.get(1)?,
                model,
                model_display,
                model_resolved,
                rate_key: row.get(5)?,
                workspace_key: String::new(),
                workspace_name: String::new(),
                session: None,
                native_id: None,
                tokens,
                cache_creation_short: row.get(10)?,
                cache_creation_long: row.get(11)?,
                requests,
                metadata: RecordMetadata {
                    credits: row.get(14)?,
                    ..RecordMetadata::default()
                },
            };
            let quote = pricer.quote(&record);
            item.cost_cny += quote.cost_cny;
            item.unpriced_requests = item
                .unpriced_requests
                .saturating_add(quote.unpriced_requests);
            *models[idx].entry(record.model_display).or_default() += tokens.total();
        }
        for (item, model_tokens) in batch.iter_mut().zip(models) {
            if item.tokens.total() == 0 && item.requests == 0 {
                continue;
            }
            item.primary_model = model_tokens
                .into_iter()
                .max_by_key(|(_, total)| *total)
                .map(|(model, _)| model);
        }
    }
    Ok(())
}

type SessionRefSet = BTreeSet<(String, String)>;
type NativeSubsessionMap = HashMap<(String, Vec<u8>, String), SessionRefSet>;
type HostSubsessionMap = HashMap<(String, String), SessionRefSet>;

#[derive(Default)]
struct SubsessionMaps {
    native: NativeSubsessionMap,
    host: HostSubsessionMap,
}

fn collect_native_subsession_batch(
    connection: &rusqlite::Connection,
    batch: &[String],
    placeholders: &str,
    filter: &SessionListFilter<'_>,
    table: &str,
    has_link_archived: bool,
    maps: &mut SubsessionMaps,
) -> Result<()> {
    let mut clauses = vec![format!("s.parent_session_id IN ({placeholders})")];
    let mut bound: Vec<Value> = batch.iter().map(|id| Value::Text(id.clone())).collect();
    append_excluded_distro_clauses(&mut clauses, &mut bound, "s", filter.excluded_distros);
    if let Some(archived) = filter.archived {
        if has_link_archived {
            let link_arch = "COALESCE((SELECT sl.archived FROM session_links sl WHERE sl.tool = s.tool AND sl.acp_session_id = s.session_id AND (sl.native_scope IS NULL OR sl.native_scope = s.scope) ORDER BY sl.native_scope IS NULL, sl.updated_at DESC LIMIT 1), 0)";
            if archived {
                clauses.push(format!("(s.archived = 1 OR {link_arch} = 1)"));
            } else {
                clauses.push(format!("(s.archived = 0 AND {link_arch} = 0)"));
            }
        } else {
            clauses.push("s.archived = ?".to_owned());
            bound.push(Value::Integer(i64::from(archived)));
        }
    }
    let sql = format!(
        "SELECT s.tool, s.scope, s.parent_session_id, s.session_id FROM {table} s WHERE {}",
        clauses.join(" AND ")
    );
    let mut stmt = connection.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(&bound), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Vec<u8>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (tool_id, scope, parent_id, child_id) = row?;
        if parent_id != child_id {
            if !host_links::is_wsl_unc_scope(&scope) {
                maps.host
                    .entry((tool_id.clone(), parent_id.clone()))
                    .or_default()
                    .insert((tool_id.clone(), child_id.clone()));
            }
            maps.native
                .entry((tool_id.clone(), scope, parent_id))
                .or_default()
                .insert((tool_id, child_id));
        }
    }
    Ok(())
}

fn collect_link_subsession_batch(
    connection: &rusqlite::Connection,
    batch: &[String],
    placeholders: &str,
    archived_filter: Option<bool>,
    table: &str,
    has_link_archived: bool,
    maps: &mut SubsessionMaps,
) -> Result<()> {
    let mut archived_clause = if let Some(archived) = archived_filter
        && has_link_archived
    {
        format!(" AND l.archived = {}", i64::from(archived))
    } else {
        String::new()
    };
    archived_clause.push_str(&link_native_parent_guard_sql(table));
    let link_sql = format!(
        "SELECT COALESCE((SELECT p.tool FROM session_links p
                          WHERE p.host_instance_id = l.host_instance_id
                            AND p.host_session_id = l.parent_host_session_id
                          ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id
                          LIMIT 1),
                         l.tool) AS resolved_parent_tool,
                COALESCE((SELECT p.acp_session_id FROM session_links p
                          WHERE p.host_instance_id = l.host_instance_id
                            AND p.host_session_id = l.parent_host_session_id
                          ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id
                          LIMIT 1),
                         l.parent_host_session_id) AS resolved_parent,
                l.tool AS child_tool,
                l.acp_session_id AS child_id
         FROM session_links l
         WHERE l.parent_host_session_id IS NOT NULL
           AND TRIM(l.parent_host_session_id) != ''{archived_clause}
           AND COALESCE((SELECT p.acp_session_id FROM session_links p
                         WHERE p.host_instance_id = l.host_instance_id
                           AND p.host_session_id = l.parent_host_session_id
                         ORDER BY p.native_scope IS NULL, p.updated_at DESC, p.tool, p.acp_session_id
                         LIMIT 1),
                        l.parent_host_session_id) IN ({placeholders})"
    );
    let mut lstmt = connection.prepare_cached(&link_sql)?;
    let lrows = lstmt.query_map(params_from_iter(batch.iter().map(String::as_str)), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    for pair in lrows {
        let (parent_tool, parent_id, child_tool, child_id) = pair?;
        if parent_id != child_id || parent_tool != child_tool {
            maps.host
                .entry((parent_tool, parent_id))
                .or_default()
                .insert((child_tool, child_id));
        }
    }
    Ok(())
}

fn populate_subsession_counts(
    connection: &rusqlite::Connection,
    items: &mut [SessionListItem],
    filter: &SessionListFilter<'_>,
    table: &str,
    has_links: bool,
) -> Result<()> {
    if items.is_empty() {
        return Ok(());
    }
    let has_link_archived = has_links && host_links::has_archived_column(connection);
    let mut maps = SubsessionMaps::default();
    let parent_ids: Vec<String> = items
        .iter()
        .map(|item| item.session.key.id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    for batch in parent_ids.chunks(SESSION_BATCH) {
        let placeholders = vec!["?"; batch.len()].join(",");
        collect_native_subsession_batch(
            connection,
            batch,
            &placeholders,
            filter,
            table,
            has_link_archived,
            &mut maps,
        )?;
        if has_links {
            collect_link_subsession_batch(
                connection,
                batch,
                &placeholders,
                filter.archived,
                table,
                has_link_archived,
                &mut maps,
            )?;
        }
    }
    for item in items {
        let tool_id = item.tool.id().to_owned();
        if item.host_only {
            item.subsession_count = maps
                .host
                .get(&(tool_id, item.session.key.id.clone()))
                .map_or(0, BTreeSet::len);
            continue;
        }
        let mut children = maps
            .native
            .get(&(
                tool_id.clone(),
                item.session.key.scope.clone(),
                item.session.key.id.clone(),
            ))
            .cloned()
            .unwrap_or_default();
        if has_links
            && !host_links::is_wsl_unc_scope(&item.session.key.scope)
            && let Some(extra) = maps.host.get(&(tool_id, item.session.key.id.clone()))
        {
            children.extend(extra.iter().cloned());
        }
        item.subsession_count = children.len();
    }
    Ok(())
}

type NativeTitleMap = HashMap<(String, Vec<u8>, String), String>;
type LinkTitleMap = HashMap<(String, String), String>;
type LinkParentMetaMap = HashMap<String, (String, Option<String>)>;

fn collect_native_parent_titles(
    connection: &rusqlite::Connection,
    table: &str,
    batch: &[String],
    placeholders: &str,
    native_titles: &mut NativeTitleMap,
    link_titles: &mut LinkTitleMap,
) -> Result<()> {
    let native_sql = format!(
        "SELECT s.tool, s.scope, s.session_id, s.title
         FROM {table} s
         WHERE s.session_id IN ({placeholders})
           AND s.title IS NOT NULL
           AND TRIM(s.title) != ''"
    );
    let mut stmt = connection.prepare_cached(&native_sql)?;
    let rows = stmt.query_map(params_from_iter(batch.iter().map(String::as_str)), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Vec<u8>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (tool_id, scope, sid, title) = row?;
        let trimmed = title.trim();
        if !trimmed.is_empty() {
            if !host_links::is_wsl_unc_scope(&scope) {
                link_titles
                    .entry((tool_id.clone(), sid.clone()))
                    .or_insert_with(|| trimmed.to_owned());
            }
            native_titles.insert((tool_id, scope, sid), trimmed.to_owned());
        }
    }
    Ok(())
}

fn collect_link_parent_titles(
    connection: &rusqlite::Connection,
    batch: &[String],
    placeholders: &str,
    has_tool_instance: bool,
    link_titles: &mut LinkTitleMap,
    parent_meta: &mut LinkParentMetaMap,
) -> Result<()> {
    let link_sql = format!(
        "SELECT l.tool, l.acp_session_id, l.host_session_id, l.title, l.agent_id
         FROM session_links l
         WHERE l.acp_session_id IN ({placeholders}) OR l.host_session_id IN ({placeholders})
         ORDER BY l.native_scope IS NULL, l.updated_at DESC, l.tool, l.acp_session_id"
    );
    let doubled = batch.iter().chain(batch.iter()).map(String::as_str);
    let mut lstmt = connection.prepare_cached(&link_sql)?;
    let lrows = lstmt.query_map(params_from_iter(doubled), |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    for row in lrows {
        let (tool_id, acp_id, host_id, title, agent_id) = row?;
        let tool_key = if has_tool_instance && let Some(base) = Tool::from_id(&tool_id) {
            crate::desktop_host::host_agent_tool_key(base, &agent_id)
        } else {
            tool_id.clone()
        };
        let clean_title = title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(ToOwned::to_owned);
        parent_meta
            .entry(acp_id.clone())
            .or_insert_with(|| (tool_key.clone(), clean_title.clone()));
        parent_meta
            .entry(host_id.clone())
            .or_insert_with(|| (tool_key, clean_title.clone()));
        if let Some(trimmed) = clean_title {
            link_titles
                .entry((tool_id.clone(), acp_id))
                .or_insert_with(|| trimmed.clone());
            link_titles.entry((tool_id, host_id)).or_insert(trimmed);
        }
    }
    Ok(())
}

fn populate_parent_titles(
    connection: &rusqlite::Connection,
    items: &mut [SessionListItem],
    table: &str,
    has_links: bool,
    has_tool_instance: bool,
) -> Result<()> {
    let parent_ids: Vec<String> = items
        .iter()
        .filter_map(|item| {
            let pid = item.session.relation.parent_session_id.as_deref()?.trim();
            if pid.is_empty() || pid == item.session.key.id {
                return None;
            }
            Some(pid.to_owned())
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if parent_ids.is_empty() {
        return Ok(());
    }

    let mut native_titles: NativeTitleMap = HashMap::new();
    let mut link_titles: LinkTitleMap = HashMap::new();
    let mut parent_meta: LinkParentMetaMap = HashMap::new();
    for batch in parent_ids.chunks(SESSION_BATCH) {
        let placeholders = vec!["?"; batch.len()].join(",");
        collect_native_parent_titles(
            connection,
            table,
            batch,
            &placeholders,
            &mut native_titles,
            &mut link_titles,
        )?;
        if has_links {
            collect_link_parent_titles(
                connection,
                batch,
                &placeholders,
                has_tool_instance,
                &mut link_titles,
                &mut parent_meta,
            )?;
        }
    }

    for item in items {
        let Some(pid) = item
            .session
            .relation
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != item.session.key.id)
        else {
            continue;
        };
        let tool_id = item.tool.id().to_owned();
        if item.host_only {
            let meta = parent_meta.get(pid);
            let resolved_tool = item
                .parent_tool
                .clone()
                .or_else(|| meta.map(|(t, _)| t.clone()))
                .unwrap_or_else(|| item.tool_key.clone());
            let base_parent_tool = dm_core::base_tool_from_key(&resolved_tool)
                .map_or_else(|| resolved_tool.clone(), |t| t.id().to_owned());
            item.parent_tool = Some(resolved_tool);
            item.parent_title = link_titles
                .get(&(base_parent_tool, pid.to_owned()))
                .cloned()
                .or_else(|| meta.and_then(|(_, title)| title.clone()))
                .or_else(|| link_titles.get(&(tool_id, pid.to_owned())).cloned());
        } else if has_links
            && item.host_linked
            && !host_links::is_wsl_unc_scope(&item.session.key.scope)
        {
            let meta = parent_meta.get(pid);
            let resolved_tool = item
                .parent_tool
                .clone()
                .or_else(|| meta.map(|(t, _)| t.clone()))
                .unwrap_or_else(|| item.tool_key.clone());
            let base_parent_tool = dm_core::base_tool_from_key(&resolved_tool)
                .map_or_else(|| resolved_tool.clone(), |t| t.id().to_owned());
            item.parent_tool = Some(resolved_tool);
            item.parent_title = native_titles
                .get(&(
                    base_parent_tool.clone(),
                    item.session.key.scope.clone(),
                    pid.to_owned(),
                ))
                .cloned()
                .or_else(|| {
                    link_titles
                        .get(&(base_parent_tool, pid.to_owned()))
                        .cloned()
                })
                .or_else(|| meta.and_then(|(_, title)| title.clone()));
        } else {
            item.parent_tool = Some(item.tool_key.clone());
            item.parent_title = native_titles
                .get(&(tool_id, item.session.key.scope.clone(), pid.to_owned()))
                .cloned();
        }
    }
    Ok(())
}
