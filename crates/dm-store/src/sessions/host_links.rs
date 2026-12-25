use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use anyhow::Result;
use dm_core::{IndexedSession, SessionKey, SessionRelation, Tokens, Tool, Workspace};
use rusqlite::{Connection, Transaction, params, params_from_iter};

use super::{SessionHierarchyFilter, SessionListFilter, SessionListItem};
use crate::desktop_host::{self, HostPreviewTarget, HostSessionLink, is_meaningful_title};

pub(crate) const SESSION_LINKS_V11: &str = "
CREATE TABLE IF NOT EXISTS session_links (
    host_instance_id TEXT NOT NULL,
    host_session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    acp_session_id TEXT NOT NULL,
    native_scope BLOB,
    parent_host_session_id TEXT,
    title TEXT,
    project_path TEXT,
    origin TEXT,
    model TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    takeover_linked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (host_instance_id, host_session_id, tool, acp_session_id)
);
CREATE INDEX IF NOT EXISTS idx_session_links_lookup
    ON session_links(tool, acp_session_id);
CREATE INDEX IF NOT EXISTS idx_session_links_host
    ON session_links(host_instance_id, host_session_id);";

pub(crate) const SESSION_LINKS_ARCHIVED_V14: &str =
    "ALTER TABLE session_links ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;";

pub(super) fn has_archived_column(conn: &Connection) -> bool {
    conn.prepare("SELECT archived FROM session_links LIMIT 0")
        .is_ok()
}

pub(super) fn is_wsl_unc_scope(scope: &[u8]) -> bool {
    let Ok(raw) = std::str::from_utf8(scope) else {
        return false;
    };
    let lower = raw.replace('/', "\\").to_ascii_lowercase();
    lower.starts_with(r"\\wsl.localhost\") || lower.starts_with(r"\\wsl$\")
}

/// Synchronize discovered external desktop host metadata links into `session_links`.
///
/// Strictly stores metadata only (never message bodies or metering figures).
pub(crate) fn sync_links(tx: &Transaction<'_>, links: &[HostSessionLink]) -> Result<bool> {
    if !tx.table_exists(None, "session_links")? {
        return Ok(false);
    }

    let with_archived = has_archived_column(tx);
    let mut existing: Vec<StoredLinkRow> = Vec::new();
    {
        let archived_expr = if with_archived { "archived" } else { "0" };
        let mut stmt = tx.prepare(&format!(
            "SELECT host_instance_id, host_session_id, agent_id, tool, acp_session_id,
                    native_scope, parent_host_session_id, title, project_path, origin,
                    model, created_at, updated_at, takeover_linked, {archived_expr}
             FROM session_links
             ORDER BY host_instance_id, host_session_id, tool, acp_session_id"
        ))?;
        let rows = stmt.query_map([], StoredLinkRow::from_row)?;
        for row in rows {
            existing.push(row?);
        }
    }

    let mut select_native = tx.prepare_cached(
        "SELECT scope, workspace_key
         FROM visible_sessions
         WHERE tool = ?1 AND session_id = ?2",
    )?;
    let mut desired: Vec<StoredLinkRow> = Vec::with_capacity(links.len());
    for link in links {
        let candidates: Vec<(Vec<u8>, String)> = select_native
            .query_map(params![link.tool.id(), &link.acp_session_id], |r| {
                Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let local_candidates: Vec<(Vec<u8>, String)> = candidates
            .into_iter()
            .filter(|(scope, _)| !is_wsl_unc_scope(scope))
            .collect();
        let native_scope = match local_candidates.len() {
            0 => None,
            1 => Some(local_candidates[0].0.clone()),
            _ => pick_matching_scope(&local_candidates, link.project_path.as_deref()),
        };
        desired.push(StoredLinkRow {
            host_instance_id: link.host_instance_id.clone(),
            host_session_id: link.host_session_id.clone(),
            agent_id: link.agent_id.clone(),
            tool: link.tool.id().to_owned(),
            acp_session_id: link.acp_session_id.clone(),
            native_scope,
            parent_host_session_id: link.parent_host_session_id.clone(),
            title: link.title.clone(),
            project_path: link.project_path.clone(),
            origin: link.origin.clone(),
            model: link.model.clone(),
            created_at: link.created_at,
            updated_at: link.updated_at,
            takeover_linked: link.takeover_linked,
            archived: link.archived,
        });
    }
    desired.sort_by(|a, b| {
        (
            &a.host_instance_id,
            &a.host_session_id,
            &a.tool,
            &a.acp_session_id,
        )
            .cmp(&(
                &b.host_instance_id,
                &b.host_session_id,
                &b.tool,
                &b.acp_session_id,
            ))
    });

    if desired == existing {
        return Ok(false);
    }

    tx.execute("DELETE FROM session_links", [])?;
    insert_desired_links(tx, &desired, with_archived)?;
    Ok(true)
}

fn insert_desired_links(
    tx: &Transaction<'_>,
    desired: &[StoredLinkRow],
    with_archived: bool,
) -> Result<()> {
    if with_archived {
        let mut insert = tx.prepare(
            "INSERT OR REPLACE INTO session_links
                (host_instance_id, host_session_id, agent_id, tool, acp_session_id,
                 native_scope, parent_host_session_id, title, project_path, origin,
                 model, created_at, updated_at, takeover_linked, archived)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
        )?;
        for row in desired {
            insert.execute(params![
                row.host_instance_id,
                row.host_session_id,
                row.agent_id,
                row.tool,
                row.acp_session_id,
                row.native_scope,
                row.parent_host_session_id,
                row.title,
                row.project_path,
                row.origin,
                row.model,
                row.created_at,
                row.updated_at,
                i64::from(row.takeover_linked),
                i64::from(row.archived),
            ])?;
        }
    } else {
        let mut insert = tx.prepare(
            "INSERT OR REPLACE INTO session_links
                (host_instance_id, host_session_id, agent_id, tool, acp_session_id,
                 native_scope, parent_host_session_id, title, project_path, origin,
                 model, created_at, updated_at, takeover_linked)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        )?;
        for row in desired {
            insert.execute(params![
                row.host_instance_id,
                row.host_session_id,
                row.agent_id,
                row.tool,
                row.acp_session_id,
                row.native_scope,
                row.parent_host_session_id,
                row.title,
                row.project_path,
                row.origin,
                row.model,
                row.created_at,
                row.updated_at,
                i64::from(row.takeover_linked),
            ])?;
        }
    }
    Ok(())
}

fn pick_matching_scope(
    candidates: &[(Vec<u8>, String)],
    project_path: Option<&str>,
) -> Option<Vec<u8>> {
    if let Some(proj) = project_path {
        let norm_proj = normalize_path(proj);
        if let Some((scope, _)) = candidates.iter().find(|(_, ws)| {
            !ws.is_empty() && ws != "__unknown__" && normalize_path(ws) == norm_proj
        }) {
            return Some(scope.clone());
        }
    }
    candidates.first().map(|(scope, _)| scope.clone())
}

fn normalize_path(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(r"\\?\")
        .trim_end_matches(['/', '\\'])
        .replace('\\', "/")
        .to_ascii_lowercase()
}

#[derive(PartialEq, Eq)]
struct StoredLinkRow {
    host_instance_id: String,
    host_session_id: String,
    agent_id: String,
    tool: String,
    acp_session_id: String,
    native_scope: Option<Vec<u8>>,
    parent_host_session_id: Option<String>,
    title: Option<String>,
    project_path: Option<String>,
    origin: Option<String>,
    model: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
    takeover_linked: bool,
    archived: bool,
}

impl StoredLinkRow {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            host_instance_id: row.get(0)?,
            host_session_id: row.get(1)?,
            agent_id: row.get(2)?,
            tool: row.get(3)?,
            acp_session_id: row.get(4)?,
            native_scope: row.get(5)?,
            parent_host_session_id: row.get(6)?,
            title: row.get(7)?,
            project_path: row.get(8)?,
            origin: row.get(9)?,
            model: row.get(10)?,
            created_at: row.get(11)?,
            updated_at: row.get(12)?,
            takeover_linked: row.get::<_, i64>(13)? != 0,
            archived: row.get::<_, i64>(14)? != 0,
        })
    }
}

/// Enrich native local session list items with linked external host titles, workspaces, and parent relations.
pub(super) fn enrich_native_items(
    conn: &Connection,
    items: &mut [&mut SessionListItem],
    has_archived: bool,
    has_tool_instance: bool,
) -> Result<()> {
    let archived_expr = if has_archived { "l.archived" } else { "0" };
    for batch in items.chunks_mut(super::SESSION_BATCH) {
        let values = vec!["(?,?,?,?)"; batch.len()].join(",");
        let mut stmt = conn.prepare_cached(&format!(
            "WITH page(idx,tool,scope,session_id) AS (VALUES {values})
             SELECT p.idx,l.host_session_id,
                    COALESCE((SELECT parent.acp_session_id FROM session_links parent
                              WHERE parent.host_instance_id = l.host_instance_id
                                AND parent.host_session_id = l.parent_host_session_id
                              ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                              LIMIT 1),
                             l.parent_host_session_id),
                    l.title,l.project_path,l.origin,l.model,l.takeover_linked,{archived_expr},
                    (SELECT parent.tool FROM session_links parent
                     WHERE parent.host_instance_id = l.host_instance_id
                       AND parent.host_session_id = l.parent_host_session_id
                     ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                     LIMIT 1),
                    (SELECT parent.agent_id FROM session_links parent
                     WHERE parent.host_instance_id = l.host_instance_id
                       AND parent.host_session_id = l.parent_host_session_id
                     ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                     LIMIT 1)
             FROM page p CROSS JOIN session_links l
             ON l.tool = p.tool AND l.acp_session_id = p.session_id
                 AND (l.native_scope = p.scope OR l.native_scope IS NULL)
             ORDER BY p.idx, l.native_scope IS NULL, l.updated_at DESC"
        ))?;
        let mut rows = stmt.query(params_from_iter(super::session_params(batch)))?;
        while let Some(row) = rows.next()? {
            let idx: usize = row.get(0)?;
            let item = &mut *batch[idx];
            // Exact native scope wins over a newer unscoped match.
            if item.host_linked {
                continue;
            }
            item.host_linked = true;
            item.host_session_id = Some(row.get(1)?);
            item.takeover_linked = row.get(7)?;
            if row.get::<_, i64>(8)? != 0 {
                item.session.archived = true;
            }
            let title: Option<String> = row.get(3)?;
            if let Some(title) = title.filter(|t| is_meaningful_title(t)) {
                item.session.title = Some(title);
            } else if item
                .session
                .title
                .as_deref()
                .is_some_and(|t| !is_meaningful_title(t))
            {
                item.session.title = None;
            }
            if item.session.workspace.key == "__unknown__"
                && let Some(project) = row.get::<_, Option<String>>(4)?
                && !project.trim().is_empty()
            {
                item.session.workspace = Workspace::from_path(Some(&project));
            }
            if item.session.relation.parent_session_id.is_none() {
                item.session.relation.parent_session_id = row.get(2)?;
                let parent_tool_raw: Option<String> = row.get(9)?;
                let parent_agent_id: Option<String> = row.get(10)?;
                item.parent_tool = parent_tool_raw.map(|raw| {
                    if has_tool_instance
                        && let (Some(base), Some(agent_id)) =
                            (Tool::from_id(&raw), parent_agent_id.as_deref())
                    {
                        desktop_host::host_agent_tool_key(base, agent_id)
                    } else {
                        raw
                    }
                });
            }
            // A native swarm thread keeps its native classification over the link origin.
            if item.session.relation.session_origin.is_none()
                && !item
                    .session
                    .relation
                    .thread_source
                    .as_deref()
                    .is_some_and(|source| source.eq_ignore_ascii_case("swarm"))
            {
                item.session.relation.session_origin = row.get(5)?;
            }
            if item.primary_model.is_none() {
                item.primary_model = row.get(6)?;
            }
        }
    }
    Ok(())
}

/// Load unmatched local `host_only` sessions (sessions present in `session_links` with no matching
/// local native row in `visible_sessions`), applying identical filter semantics.
pub(super) fn load_host_only_items(
    conn: &Connection,
    filter: &SessionListFilter<'_>,
    table: &str,
    has_archived: bool,
    has_tool_instance: bool,
) -> Result<(Vec<SessionListItem>, BTreeMap<String, usize>)> {
    if !has_archived && filter.archived == Some(true) {
        return Ok((Vec::new(), BTreeMap::new()));
    }
    let archived_expr = if has_archived { "l.archived" } else { "0" };

    let sql = format!(
        "SELECT l.host_instance_id, l.host_session_id, l.tool, l.acp_session_id,
                COALESCE((SELECT parent.acp_session_id FROM session_links parent
                          WHERE parent.host_instance_id = l.host_instance_id
                            AND parent.host_session_id = l.parent_host_session_id
                          ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                          LIMIT 1),
                         l.parent_host_session_id),
                l.title, l.project_path, l.origin, l.model,
                l.created_at, l.updated_at, l.takeover_linked, {archived_expr},
                (SELECT parent.tool FROM session_links parent
                 WHERE parent.host_instance_id = l.host_instance_id
                   AND parent.host_session_id = l.parent_host_session_id
                 ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                 LIMIT 1),
                l.agent_id,
                (SELECT parent.agent_id FROM session_links parent
                 WHERE parent.host_instance_id = l.host_instance_id
                   AND parent.host_session_id = l.parent_host_session_id
                 ORDER BY parent.native_scope IS NULL, parent.updated_at DESC, parent.tool, parent.acp_session_id
                 LIMIT 1)
         FROM session_links l
         WHERE NOT EXISTS (
               SELECT 1 FROM {table} v
               WHERE v.tool = l.tool
                 AND v.session_id = l.acp_session_id
                 AND instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\\'), '\\\\wsl.localhost\\') != 1
                 AND instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\\'), '\\\\wsl$\\') != 1
           )"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;

    let parents_with_children = if filter.hierarchy == Some(SessionHierarchyFilter::WithSubs) {
        Some(load_parent_ids_with_children(conn, table, filter)?)
    } else {
        None
    };

    let mut matched = Vec::new();
    let mut tool_counts: BTreeMap<String, usize> = BTreeMap::new();
    let search_lower = filter
        .search
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    while let Some(row) = rows.next()? {
        if let Some((tool_key, item)) = host_only_row_to_item(
            row,
            filter,
            search_lower.as_deref(),
            parents_with_children.as_ref(),
            has_tool_instance,
        )? {
            *tool_counts.entry(tool_key).or_default() += 1;
            if let Some(item) = item {
                matched.push(item);
            }
        }
    }
    Ok((matched, tool_counts))
}

fn load_parent_ids_with_children(
    conn: &Connection,
    table: &str,
    filter: &SessionListFilter<'_>,
) -> Result<BTreeSet<(String, String)>> {
    let mut parents = BTreeSet::new();
    let mut native_clauses = vec![
        "s.parent_session_id IS NOT NULL".to_owned(),
        "TRIM(s.parent_session_id) != ''".to_owned(),
        "s.parent_session_id != s.session_id".to_owned(),
        r"instr(replace(lower(CAST(s.scope AS TEXT)), '/', '\'), '\\wsl.localhost\') != 1"
            .to_owned(),
        r"instr(replace(lower(CAST(s.scope AS TEXT)), '/', '\'), '\\wsl$\') != 1".to_owned(),
    ];
    let mut bound: Vec<rusqlite::types::Value> = Vec::new();
    for distro in filter.excluded_distros {
        for host in ["wsl.localhost", "wsl$"] {
            native_clauses.push(
                r"instr(replace(lower(CAST(s.scope AS TEXT)), '/', '\') || '\', ?) != 1".to_owned(),
            );
            bound.push(rusqlite::types::Value::Text(format!(
                r"\\{host}\{}\",
                distro.to_ascii_lowercase()
            )));
        }
    }
    if let Some(archived) = filter.archived {
        native_clauses.push("s.archived = ?".to_owned());
        bound.push(rusqlite::types::Value::Integer(i64::from(archived)));
    }
    let native_sql = format!(
        "SELECT DISTINCT s.tool, s.parent_session_id FROM {table} s WHERE {}",
        native_clauses.join(" AND ")
    );
    let mut nstmt = conn.prepare(&native_sql)?;
    for row in nstmt.query_map(params_from_iter(&bound), |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })? {
        parents.insert(row?);
    }
    let archived_clause = if let Some(archived) = filter.archived
        && has_archived_column(conn)
    {
        format!(" AND l.archived = {}", i64::from(archived))
    } else {
        String::new()
    };
    let native_parent_guard = super::link_native_parent_guard_sql(table);
    let link_sql = format!(
        "SELECT DISTINCT
            COALESCE((SELECT p.tool FROM session_links p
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
            l.acp_session_id
        FROM session_links l
        WHERE l.parent_host_session_id IS NOT NULL
          AND TRIM(l.parent_host_session_id) != ''{archived_clause}{native_parent_guard}"
    );
    let mut lstmt = conn.prepare(&link_sql)?;
    for row in lstmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })? {
        let (parent_tool, parent_id, child_tool, child_id) = row?;
        if !parent_id.trim().is_empty() && (parent_id != child_id || parent_tool != child_tool) {
            parents.insert((parent_tool, parent_id));
        }
    }
    Ok(parents)
}

fn is_host_only_sub_session(parent_session_id: Option<&str>, origin: Option<&str>) -> bool {
    if parent_session_id.is_some_and(|p| !p.trim().is_empty()) {
        return true;
    }
    matches!(
        origin.map(str::to_ascii_lowercase).as_deref(),
        Some("subagent" | "swarm" | "guardian" | "fork")
    )
}

#[expect(
    clippy::too_many_lines,
    reason = "Projects host-only session_links rows with full filter, search, and sandbox tool_key parity"
)]
fn host_only_row_to_item(
    row: &rusqlite::Row<'_>,
    filter: &SessionListFilter<'_>,
    search_lower: Option<&str>,
    parents_with_children: Option<&BTreeSet<(String, String)>>,
    has_tool_instance: bool,
) -> rusqlite::Result<Option<(String, Option<SessionListItem>)>> {
    let host_instance_id: String = row.get(0)?;
    let host_session_id: String = row.get(1)?;
    let tool_id: String = row.get(2)?;
    let Some(tool) = Tool::from_id(&tool_id) else {
        return Ok(None);
    };
    let acp_session_id: String = row.get(3)?;
    let parent_session_id: Option<String> = row.get(4)?;
    let title: Option<String> = row.get(5)?;
    let project_path: Option<String> = row.get(6)?;
    let origin: Option<String> = row.get(7)?;
    let model: Option<String> = row.get(8)?;
    let created_at: Option<i64> = row.get(9)?;
    let updated_at: Option<i64> = row.get(10)?;
    let takeover_linked = row.get::<_, i64>(11)? != 0;
    let archived = row.get::<_, i64>(12)? != 0;
    let parent_tool_raw: Option<String> = row.get(13)?;
    let agent_id: String = row.get(14)?;
    let parent_agent_id: Option<String> = row.get(15)?;
    let tool_key = if has_tool_instance {
        desktop_host::host_agent_tool_key(tool, &agent_id)
    } else {
        tool_id.clone()
    };
    let parent_tool = parent_tool_raw.map(|raw| {
        if has_tool_instance
            && let (Some(base), Some(p_agent)) = (Tool::from_id(&raw), parent_agent_id.as_deref())
        {
            desktop_host::host_agent_tool_key(base, p_agent)
        } else {
            raw
        }
    });

    if let Some(want_parent) = filter
        .parent_session_id
        .map(str::trim)
        .filter(|v| !v.is_empty())
        && (acp_session_id == want_parent
            || parent_session_id.as_deref().map(str::trim) != Some(want_parent))
    {
        return Ok(None);
    }
    match filter.hierarchy {
        Some(SessionHierarchyFilter::SubOnly)
            if !is_host_only_sub_session(parent_session_id.as_deref(), origin.as_deref()) =>
        {
            return Ok(None);
        }
        Some(SessionHierarchyFilter::WithSubs)
            if !parents_with_children
                .is_some_and(|set| set.contains(&(tool_id.clone(), acp_session_id.clone()))) =>
        {
            return Ok(None);
        }
        _ => {}
    }
    if filter.archived.is_some_and(|want| want != archived) {
        return Ok(None);
    }

    let workspace = Workspace::from_path(project_path.as_deref());
    if let Some(ws_filter) = filter.workspace.filter(|v| !v.is_empty())
        && workspace.key != ws_filter
    {
        return Ok(None);
    }
    if let Some(q) = search_lower {
        let hit = title
            .as_deref()
            .is_some_and(|t| t.to_lowercase().contains(q))
            || acp_session_id.to_lowercase().contains(q)
            || host_session_id.to_lowercase().contains(q)
            || workspace.name.to_lowercase().contains(q)
            || workspace.key.to_lowercase().contains(q);
        if !hit {
            return Ok(None);
        }
    }

    if !filter.includes_tool(&tool_key) {
        return Ok(Some((tool_key, None)));
    }

    let scope = format!("desktop-host:{host_instance_id}").into_bytes();
    Ok(Some((
        tool_key.clone(),
        Some(SessionListItem {
            tool,
            tool_key,
            session: IndexedSession {
                key: SessionKey {
                    scope,
                    id: acp_session_id,
                },
                workspace,
                title: title.filter(|t| is_meaningful_title(t)),
                created_at,
                updated_at,
                archived,
                relation: SessionRelation {
                    parent_session_id,
                    session_origin: origin,
                    thread_source: Some("desktop_host".to_owned()),
                },
            },
            tokens: Tokens::default(),
            requests: 0,
            cost_cny: 0.0,
            unpriced_requests: 0,
            primary_model: model,
            host_linked: true,
            host_only: true,
            host_session_id: Some(host_session_id),
            takeover_linked,
            subsession_count: 0,
            parent_title: None,
            parent_tool,
        }),
    )))
}

struct PreviewTargetRow {
    host_dir: String,
    host_sid: String,
    agent_id: String,
    acp_sid: String,
    native_scope: Option<Vec<u8>>,
}

/// Resolve a read-only external desktop host preview target for a local session.
///
/// Strictly rejects WSL UNC scopes so cross-device visibility boundaries cannot be bypassed.
pub(super) fn resolve_preview_target(
    conn: &Connection,
    tool: Tool,
    session_id: &str,
    scope: Option<&[u8]>,
) -> Result<Option<HostPreviewTarget>> {
    if scope.is_some_and(is_wsl_unc_scope) || !conn.table_exists(None, "session_links")? {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT host_instance_id, host_session_id, agent_id, acp_session_id, native_scope
         FROM session_links
         WHERE (tool = ?1 AND acp_session_id = ?2)
            OR (tool = ?1 AND host_session_id = ?2)
         ORDER BY updated_at DESC",
    )?;
    let rows: Vec<PreviewTargetRow> = stmt
        .query_map(params![tool.id(), session_id], |r| {
            Ok(PreviewTargetRow {
                host_dir: r.get(0)?,
                host_sid: r.get(1)?,
                agent_id: r.get(2)?,
                acp_sid: r.get(3)?,
                native_scope: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;

    let picked = if let Some(req_scope) = scope {
        rows.iter()
            .find(|r| r.native_scope.as_deref() == Some(req_scope))
            .or_else(|| rows.iter().find(|r| r.native_scope.is_none()))
    } else {
        rows.first()
    };
    if let Some(row) = picked {
        return Ok(Some(HostPreviewTarget {
            state_dir: PathBuf::from(&row.host_dir),
            host_session_id: row.host_sid.clone(),
            agent_id: row.agent_id.clone(),
            acp_session_id: row.acp_sid.clone(),
        }));
    }

    // Fallback: direct scan of discovered state dirs if `session_links` hasn't synced yet.
    let omp_handles = desktop_host::load_omp_acp_handles();
    for dir in desktop_host::discover_state_dirs() {
        if let Ok(links) = desktop_host::scan_state_dir(&dir, &omp_handles)
            && let Some(link) = links.into_iter().find(|l| {
                l.tool == tool
                    && (l.acp_session_id == session_id || l.host_session_id == session_id)
            })
        {
            return Ok(Some(HostPreviewTarget {
                state_dir: dir,
                host_session_id: link.host_session_id,
                agent_id: link.agent_id,
                acp_session_id: link.acp_session_id,
            }));
        }
    }
    Ok(None)
}
