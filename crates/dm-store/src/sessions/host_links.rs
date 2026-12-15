use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

use anyhow::Result;
use dm_core::{IndexedSession, SessionKey, SessionRelation, Tokens, Tool, Workspace};
use rusqlite::{Connection, Transaction, params};

use super::{SessionListFilter, SessionListItem};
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

    let mut existing: Vec<StoredLinkRow> = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT host_instance_id, host_session_id, agent_id, tool, acp_session_id,
                    native_scope, parent_host_session_id, title, project_path, origin,
                    model, created_at, updated_at, takeover_linked
             FROM session_links
             ORDER BY host_instance_id, host_session_id, tool, acp_session_id",
        )?;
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
    let mut insert = tx.prepare(
        "INSERT OR REPLACE INTO session_links
            (host_instance_id, host_session_id, agent_id, tool, acp_session_id,
             native_scope, parent_host_session_id, title, project_path, origin,
             model, created_at, updated_at, takeover_linked)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
    )?;
    for row in &desired {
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
    Ok(true)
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
        })
    }
}

/// Enrich native local session list items with linked external host titles, workspaces, and parent relations.
pub(super) fn enrich_native_items(conn: &Connection, items: &mut [SessionListItem]) -> Result<()> {
    if items.is_empty() || !conn.table_exists(None, "session_links")? {
        return Ok(());
    }
    let mut select = conn.prepare(
        "SELECT host_session_id, native_scope, parent_host_session_id, title,
                project_path, origin, model, takeover_linked
         FROM session_links
         WHERE tool = ?1 AND acp_session_id = ?2
         ORDER BY updated_at DESC",
    )?;
    let mut parent_stmt = conn
        .prepare("SELECT acp_session_id FROM session_links WHERE host_session_id = ?1 LIMIT 1")?;

    for item in items {
        if item.host_only || is_wsl_unc_scope(&item.session.key.scope) {
            continue;
        }
        let rows: Vec<LinkMatch> = select
            .query_map(params![item.tool.id(), &item.session.key.id], |r| {
                Ok(LinkMatch {
                    host_session_id: r.get(0)?,
                    native_scope: r.get(1)?,
                    parent_host_session_id: r.get(2)?,
                    title: r.get(3)?,
                    project_path: r.get(4)?,
                    origin: r.get(5)?,
                    model: r.get(6)?,
                    takeover_linked: r.get::<_, i64>(7)? != 0,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let matched = rows
            .iter()
            .find(|m| m.native_scope.as_deref() == Some(item.session.key.scope.as_slice()))
            .or_else(|| rows.iter().find(|m| m.native_scope.is_none()));
        let Some(link) = matched else {
            continue;
        };
        item.host_linked = true;
        item.host_session_id = Some(link.host_session_id.clone());
        item.takeover_linked = link.takeover_linked;

        // Effective title priority: meaningful host title -> meaningful native title -> None.
        if let Some(host_title) = link.title.as_deref().filter(|t| is_meaningful_title(t)) {
            item.session.title = Some(host_title.to_owned());
        } else if item
            .session
            .title
            .as_deref()
            .is_some_and(|t| !is_meaningful_title(t))
        {
            item.session.title = None;
        }

        if item.session.workspace.key == "__unknown__"
            && let Some(proj) = link
                .project_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
        {
            item.session.workspace = Workspace::from_path(Some(proj));
        }

        if item.session.relation.parent_session_id.is_none()
            && let Some(parent_host_id) = link.parent_host_session_id.as_deref()
        {
            let resolved_parent = parent_stmt
                .query_map([parent_host_id], |r| r.get::<_, String>(0))?
                .flatten()
                .next()
                .unwrap_or_else(|| parent_host_id.to_owned());
            item.session.relation.parent_session_id = Some(resolved_parent);
        }
        if item.session.relation.session_origin.is_none() {
            item.session
                .relation
                .session_origin
                .clone_from(&link.origin);
        }
        if item.primary_model.is_none() {
            item.primary_model.clone_from(&link.model);
        }
    }
    Ok(())
}

struct LinkMatch {
    host_session_id: String,
    native_scope: Option<Vec<u8>>,
    parent_host_session_id: Option<String>,
    title: Option<String>,
    project_path: Option<String>,
    origin: Option<String>,
    model: Option<String>,
    takeover_linked: bool,
}

/// Load unmatched local `host_only` sessions (sessions present in `session_links` with no matching
/// local native row in `visible_sessions`), applying identical filter semantics.
pub(super) fn load_host_only_items(
    conn: &Connection,
    filter: &SessionListFilter<'_>,
    table: &str,
) -> Result<(Vec<SessionListItem>, BTreeMap<String, usize>)> {
    if !conn.table_exists(None, "session_links")? || filter.archived == Some(true) {
        return Ok((Vec::new(), BTreeMap::new()));
    }
    let mut parent_map: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT host_session_id, acp_session_id FROM session_links")?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            parent_map.entry(row.0).or_insert(row.1);
        }
    }

    let sql = format!(
        "SELECT l.host_instance_id, l.host_session_id, l.tool, l.acp_session_id,
                l.parent_host_session_id, l.title, l.project_path, l.origin, l.model,
                l.created_at, l.updated_at, l.takeover_linked
         FROM session_links l
         WHERE l.native_scope IS NULL
           AND NOT EXISTS (
               SELECT 1 FROM {table} v
               WHERE v.tool = l.tool
                 AND v.session_id = l.acp_session_id
                 AND instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\\'), '\\\\wsl.localhost\\') != 1
                 AND instr(replace(lower(CAST(v.scope AS TEXT)), '/', '\\'), '\\\\wsl$\\') != 1
           )
         ORDER BY COALESCE(l.updated_at, l.created_at, 0) DESC, l.tool, l.acp_session_id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;

    let mut matched = Vec::new();
    let mut tool_counts: BTreeMap<String, usize> = BTreeMap::new();
    let search_lower = filter
        .search
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    while let Some(row) = rows.next()? {
        if let Some((tool_id, item)) =
            host_only_row_to_item(row, filter, search_lower.as_deref(), &parent_map)?
        {
            *tool_counts.entry(tool_id).or_default() += 1;
            if let Some(item) = item {
                matched.push(item);
            }
        }
    }
    Ok((matched, tool_counts))
}

fn host_only_row_to_item(
    row: &rusqlite::Row<'_>,
    filter: &SessionListFilter<'_>,
    search_lower: Option<&str>,
    parent_map: &HashMap<String, String>,
) -> rusqlite::Result<Option<(String, Option<SessionListItem>)>> {
    let host_instance_id: String = row.get(0)?;
    let host_session_id: String = row.get(1)?;
    let tool_id: String = row.get(2)?;
    let Some(tool) = Tool::from_id(&tool_id) else {
        return Ok(None);
    };
    let acp_session_id: String = row.get(3)?;
    let parent_host_id: Option<String> = row.get(4)?;
    let title: Option<String> = row.get(5)?;
    let project_path: Option<String> = row.get(6)?;
    let origin: Option<String> = row.get(7)?;
    let model: Option<String> = row.get(8)?;
    let created_at: Option<i64> = row.get(9)?;
    let updated_at: Option<i64> = row.get(10)?;
    let takeover_linked = row.get::<_, i64>(11)? != 0;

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

    let tool_matches = if !filter.tools.is_empty() {
        filter.tools.contains(&tool)
    } else if let Some(single) = filter.tool {
        single == tool
    } else {
        true
    };
    if !tool_matches {
        return Ok(Some((tool_id, None)));
    }

    let parent_session_id = parent_host_id.as_deref().map(|pid| {
        parent_map
            .get(pid)
            .cloned()
            .unwrap_or_else(|| pid.to_owned())
    });
    let scope = format!("desktop-host:{host_instance_id}").into_bytes();
    Ok(Some((
        tool_id,
        Some(SessionListItem {
            tool,
            session: IndexedSession {
                key: SessionKey {
                    scope,
                    id: acp_session_id,
                },
                workspace,
                title: title.filter(|t| is_meaningful_title(t)),
                created_at,
                updated_at,
                archived: false,
                relation: SessionRelation {
                    parent_session_id,
                    session_origin: origin,
                    thread_source: Some("desktop_host".to_owned()),
                },
            },
            tokens: Tokens::default(),
            requests: 0,
            cost_cny: 0.0,
            primary_model: model,
            host_linked: true,
            host_only: true,
            host_session_id: Some(host_session_id),
            takeover_linked,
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
            .or_else(|| rows.first())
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
