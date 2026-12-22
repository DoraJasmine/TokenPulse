use std::collections::{BTreeMap, BTreeSet};

use dm_core::Tool;
use rusqlite::{Transaction, params};

const REASON_SUMMARY_MIRROR: &str = "summary_mirror";

pub(super) type MirrorMap = BTreeMap<(Vec<u8>, String), Vec<u8>>;
pub(super) type ScopeSet = BTreeSet<(Vec<u8>, String)>;

#[derive(Default)]
pub(super) struct RefreshOutcome {
    pub(super) mirrors: MirrorMap,
    pub(super) prior_canonicals: ScopeSet,
}

#[derive(Default)]
struct SiblingScopes {
    ide: Option<Vec<u8>>,
    cli: Option<Vec<u8>>,
}

#[derive(Default)]
struct ScopeFacts {
    has_entity: bool,
    has_usage: bool,
    workspaces: BTreeSet<String>,
}

impl ScopeFacts {
    fn is_concrete(&self) -> bool {
        self.has_entity || self.has_usage
    }
}

/// Recompute Antigravity summary-mirror aliases for all `session_id`s touched by `dirty_sessions`.
///
/// Returns a map from `(canonical_scope, session_id)` to `alias_scope` so `merge_dirty` can
/// backfill missing title/workspace metadata onto the surviving canonical row.
pub(super) fn refresh_antigravity(
    tx: &Transaction<'_>,
    dirty_sessions: &ScopeSet,
) -> rusqlite::Result<RefreshOutcome> {
    let session_ids: BTreeSet<&str> = dirty_sessions.iter().map(|(_, id)| id.as_str()).collect();
    refresh_antigravity_ids(tx, session_ids)
}

/// Backfill Antigravity summary-mirror aliases across all existing rows in an upgraded ledger.
pub(super) fn backfill_antigravity(tx: &Transaction<'_>) -> rusqlite::Result<ScopeSet> {
    let mut stmt =
        tx.prepare("SELECT DISTINCT session_id FROM session_observations WHERE tool = ?1")?;
    let ids: Vec<String> = stmt
        .query_map([Tool::Antigravity.id()], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let outcome = refresh_antigravity_ids(tx, ids.iter().map(String::as_str))?;
    let mut affected: ScopeSet = outcome.mirrors.into_keys().collect();
    affected.extend(outcome.prior_canonicals);
    Ok(affected)
}

fn collect_prior_canonicals(
    tx: &Transaction<'_>,
    tool: &str,
    session_id: &str,
    out: &mut ScopeSet,
) -> rusqlite::Result<()> {
    let mut stmt = tx.prepare_cached(
        "SELECT canonical_scope FROM session_aliases WHERE tool = ?1 AND session_id = ?2",
    )?;
    let mut rows = stmt.query(params![tool, session_id])?;
    while let Some(row) = rows.next()? {
        let canonical: Vec<u8> = row.get(0)?;
        out.insert((canonical, session_id.to_owned()));
    }
    Ok(())
}

fn refresh_antigravity_ids<'a>(
    tx: &Transaction<'_>,
    session_ids: impl IntoIterator<Item = &'a str>,
) -> rusqlite::Result<RefreshOutcome> {
    let tool = Tool::Antigravity.id();
    let mut delete_alias =
        tx.prepare_cached("DELETE FROM session_aliases WHERE tool = ?1 AND session_id = ?2")?;
    let mut select_obs = tx.prepare_cached(
        "SELECT scope, from_state, workspace_key
         FROM session_observations
         WHERE tool = ?1 AND session_id = ?2",
    )?;
    let mut select_usage = tx.prepare_cached(
        "SELECT DISTINCT session_scope
         FROM usage_records
         WHERE tool = ?1 AND session_id = ?2 AND session_scope IS NOT NULL",
    )?;
    let mut insert_alias = tx.prepare_cached(
        "INSERT OR REPLACE INTO session_aliases
            (tool, alias_scope, session_id, canonical_scope, reason)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;

    let mut mirrors = BTreeMap::new();
    let mut prior_canonicals = BTreeSet::new();
    for session_id in session_ids {
        collect_prior_canonicals(tx, tool, session_id, &mut prior_canonicals)?;
        delete_alias.execute(params![tool, session_id])?;

        let mut by_scope: BTreeMap<Vec<u8>, ScopeFacts> = BTreeMap::new();
        {
            let mut rows = select_obs.query(params![tool, session_id])?;
            while let Some(row) = rows.next()? {
                let scope: Vec<u8> = row.get(0)?;
                let from_state: bool = row.get(1)?;
                let workspace_key: String = row.get(2)?;
                let facts = by_scope.entry(scope).or_default();
                if !from_state {
                    facts.has_entity = true;
                }
                if let Some(norm) = normalize_workspace_key(&workspace_key) {
                    facts.workspaces.insert(norm);
                }
            }
        }
        {
            let mut rows = select_usage.query(params![tool, session_id])?;
            while let Some(row) = rows.next()? {
                let scope: Vec<u8> = row.get(0)?;
                by_scope.entry(scope).or_default().has_usage = true;
            }
        }

        if by_scope.len() < 2 {
            continue;
        }

        let mut sibling_groups: BTreeMap<String, SiblingScopes> = BTreeMap::new();
        for scope in by_scope.keys() {
            if let Some((base, is_cli)) = antigravity_sibling_base(scope) {
                let entry = sibling_groups.entry(base).or_default();
                if is_cli {
                    if entry.cli.is_none() {
                        entry.cli = Some(scope.clone());
                    }
                } else if entry.ide.is_none() {
                    entry.ide = Some(scope.clone());
                }
            }
        }

        for SiblingScopes {
            ide: ide_scope,
            cli: cli_scope,
        } in sibling_groups.into_values()
        {
            let (Some(ide_scope), Some(cli_scope)) = (ide_scope, cli_scope) else {
                continue;
            };
            let Some(ide_facts) = by_scope.get(&ide_scope) else {
                continue;
            };
            let Some(cli_facts) = by_scope.get(&cli_scope) else {
                continue;
            };
            if !workspaces_compatible(&ide_facts.workspaces, &cli_facts.workspaces) {
                continue;
            }
            let pair = match (ide_facts.is_concrete(), cli_facts.is_concrete()) {
                // When only IDE is concrete, or both sides are summary-only mirrors under the same
                // base dir, deterministically keep `antigravity` as canonical and merge CLI metadata.
                (true | false, false) => Some((ide_scope, cli_scope)),
                (false, true) => Some((cli_scope, ide_scope)),
                (true, true) => None,
            };
            if let Some((canonical_scope, alias_scope)) = pair {
                insert_alias.execute(params![
                    tool,
                    alias_scope,
                    session_id,
                    canonical_scope,
                    REASON_SUMMARY_MIRROR,
                ])?;
                mirrors.insert((canonical_scope, session_id.to_owned()), alias_scope);
            }
        }
    }
    Ok(RefreshOutcome {
        mirrors,
        prior_canonicals,
    })
}

fn normalize_workspace_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "__unknown__" {
        return None;
    }
    let normalized = trimmed.trim_end_matches(['/', '\\']).replace('\\', "/");
    if normalized.is_empty() {
        return None;
    }
    if is_windows_like_path(trimmed) {
        Some(normalized.to_ascii_lowercase())
    } else {
        Some(normalized)
    }
}

fn workspaces_compatible(a: &BTreeSet<String>, b: &BTreeSet<String>) -> bool {
    a.is_empty() || b.is_empty() || a.iter().any(|item| b.contains(item))
}

fn is_windows_like_path(path: &str) -> bool {
    path.starts_with("\\\\?\\")
        || path.starts_with("\\\\.\\")
        || (path.len() >= 2
            && path.as_bytes()[0].is_ascii_alphabetic()
            && path.as_bytes()[1] == b':')
}

/// Split an Antigravity root scope into `(normalized_parent_dir, is_cli)` when its final segment
/// is `antigravity` or `antigravity-cli`.
///
/// Paths from different devices (e.g. Windows drive vs `\\wsl.localhost\<distro>\...`) or
/// different isolated parent directories produce distinct base keys and are never merged.
fn antigravity_sibling_base(scope: &[u8]) -> Option<(String, bool)> {
    let raw = std::str::from_utf8(scope).ok()?;
    let trimmed = raw.trim_end_matches(['/', '\\']);
    let split_idx = trimmed.rfind(['/', '\\'])?;
    let parent = &trimmed[..split_idx];
    let leaf = &trimmed[split_idx + 1..];
    if parent.is_empty() || leaf.is_empty() {
        return None;
    }
    let windows_drive = is_windows_like_path(trimmed);
    let is_cli = if windows_drive {
        if leaf.eq_ignore_ascii_case("antigravity-cli") {
            true
        } else if leaf.eq_ignore_ascii_case("antigravity") {
            false
        } else {
            return None;
        }
    } else if leaf == "antigravity-cli" {
        true
    } else if leaf == "antigravity" {
        false
    } else {
        return None;
    };

    let base = if windows_drive {
        let stripped = parent
            .strip_prefix("\\\\?\\")
            .unwrap_or(parent)
            .replace('\\', "/");
        format!("win:{}", stripped.to_ascii_lowercase())
    } else if let Some(rest) = parent
        .strip_prefix("\\\\wsl.localhost\\")
        .or_else(|| parent.strip_prefix("\\\\wsl$\\"))
    {
        let mut parts = rest.splitn(2, ['\\', '/']);
        let distro = parts.next()?.to_ascii_lowercase();
        let inner = parts.next().unwrap_or_default().replace('\\', "/");
        format!("wsl:{distro}:{inner}")
    } else {
        format!("posix:{parent}")
    };
    Some((base, is_cli))
}
