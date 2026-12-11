use std::borrow::Cow;
#[cfg(test)]
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, ErrorKind};
use std::path::Path;

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Days, Local, NaiveDate};
#[cfg(test)]
use dm_core::{Record, UsageRow};
use dm_core::{Tokens, Tool};
use serde_json::Value;

use super::{ParsedFile, Signature, text, timestamp, usage_record};

const ACCOUNT_SESSION: &str = "cursor";

pub(super) fn parse(path: &Path) -> Result<ParsedFile> {
    let data = read_json(File::open(path)?, path)?;
    let meta_path = path.with_file_name("meta.json");
    let meta = match File::open(&meta_path) {
        Ok(file) => read_json(file, &meta_path)?,
        Err(err) if err.kind() == ErrorKind::NotFound => Value::Null,
        Err(err) => return Err(err).with_context(|| format!("opening {}", meta_path.display())),
    };

    let summary = &data["session"];
    let session = GrokSession {
        id: text(&data, "sessionId")
            .or_else(|| text(&meta, "sessionId"))
            .or_else(|| path.parent()?.file_name()?.to_str())
            .unwrap_or_default(),
        project: meta["workspacePaths"][0].as_str(),
        primary_model: text(summary, "primaryModelId"),
        time: [
            &data["updatedAt"],
            &meta["updatedAtMs"],
            &meta["createdAtMs"],
        ]
        .into_iter()
        .map(timestamp)
        .find(|&time| time > 0)
        .unwrap_or(0),
    };
    let mut parsed = ParsedFile::default();
    if let Some(turns) = data["turns"].as_array() {
        for (index, turn) in turns.iter().enumerate() {
            if !turn.is_object() {
                continue;
            }
            let turn_key = turn_key(turn, index);
            session.append(&mut parsed, turn, Some(&turn_key));
        }
    }
    if parsed.records.is_empty() {
        session.append(&mut parsed, summary, None);
    }
    Ok(parsed)
}

fn read_json(file: File, path: &Path) -> Result<Value> {
    serde_json::from_reader(BufReader::new(file))
        .with_context(|| format!("parsing {}", path.display()))
}

fn turn_key(turn: &Value, index: usize) -> Cow<'_, str> {
    for key in ["turnId", "turnNumber"] {
        if let Some(value) = text(turn, key) {
            return Cow::Borrowed(value);
        }
        match &turn[key] {
            Value::Number(number) if number.as_f64() != Some(0.0) => {
                return Cow::Owned(number.to_string());
            }
            _ => {}
        }
    }
    Cow::Owned((index + 1).to_string())
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "legacy counts floor numeric values"
)]
fn quantity(value: &Value) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .or_else(|| {
            let number = value
                .as_f64()
                .or_else(|| value.as_str()?.trim().parse().ok())?;
            number.is_finite().then_some(number.floor() as i64)
        })
        .unwrap_or_default()
}

struct GrokSession<'a> {
    id: &'a str,
    project: Option<&'a str>,
    primary_model: Option<&'a str>,
    time: i64,
}

impl GrokSession<'_> {
    fn append(&self, parsed: &mut ParsedFile, usage: &Value, turn_key: Option<&str>) {
        let time = turn_key
            .map(|_| timestamp(&usage["endedAt"]))
            .filter(|&time| time > 0)
            .unwrap_or(self.time);
        let mut add = |model: &str, model_usage: &Value, by_model: bool| {
            let input = quantity(&model_usage["inputTokens"]).max(0);
            let read = quantity(&model_usage["cachedReadTokens"]).clamp(0, input);
            let creation = quantity(&model_usage["cacheCreationTokens"]).clamp(0, input - read);
            let tokens = Tokens {
                input_other: input - read - creation,
                output: quantity(&model_usage["outputTokens"]).max(0),
                input_cache_read: read,
                input_cache_creation: creation,
            };
            if tokens.total() == 0 {
                return;
            }
            let id = self.id;
            let native_id = match turn_key {
                Some(key) => format!("grok:{id}:{key}:{model}"),
                None if by_model => format!("grok:{id}:session:{model}"),
                None => format!("grok:{id}:session"),
            };
            let signature = Signature::Native(native_id.clone());
            let mut row = usage_record(
                Tool::Cursor,
                time,
                if model.is_empty() { "unknown" } else { model },
                self.project,
                Some(id).filter(|id| !id.is_empty()),
                Some(native_id),
                tokens,
            );
            row.requests = [
                &model_usage["modelCalls"],
                &usage["modelCalls"],
                &usage["turnCount"],
            ]
            .into_iter()
            .map(quantity)
            .find(|&calls| calls != 0)
            .unwrap_or(1)
            .max(1);
            parsed.records.push((Some(signature), row));
        };
        if let Some(models) = usage["modelUsage"]
            .as_object()
            .filter(|models| !models.is_empty())
        {
            for (model, per_model) in models {
                add(model, per_model, true);
            }
        } else {
            let model = text(usage, "primaryModelId")
                .or(self.primary_model)
                .unwrap_or("unknown");
            add(model, usage, false);
        }
    }
}

pub(super) fn parse_cache(path: &Path) -> Result<ParsedFile> {
    let data = read_json(File::open(path)?, path)?;
    let cells = data["cells"]
        .as_array()
        .context("Cursor cache has no daily cells")?;
    ensure!(
        data["available"].as_bool() == Some(true)
            && text(&data, "fetchedAt")
                .is_some_and(|value| DateTime::parse_from_rfc3339(value).is_ok()),
        "Cursor account usage cache is unavailable or invalid"
    );

    let mut parsed = ParsedFile::default();
    for cell in cells {
        let total = quantity(&cell["tokens"]);
        if total <= 0 {
            continue;
        }
        let Some(time) = text(cell, "day").and_then(local_midnight) else {
            continue;
        };
        let mut row = usage_record(
            Tool::Cursor,
            time,
            text(cell, "model").unwrap_or("unknown"),
            None,
            Some(ACCOUNT_SESSION),
            None,
            assumed_split(total),
        );
        row.requests = 0;
        row.metadata.cost_estimated = true;
        parsed.records.push((None, row));
    }
    Ok(parsed)
}

fn local_midnight(day: &str) -> Option<i64> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let midnight = date.and_hms_opt(0, 0, 0)?;
    if let Some(time) = midnight.and_local_timezone(Local).earliest() {
        return Some(time.timestamp_millis());
    }
    // JS Date advances a nonexistent midnight by the size of the local clock gap.
    let prior = date.checked_sub_days(Days::new(1))?.and_hms_opt(12, 0, 0)?;
    let offset = *prior.and_local_timezone(Local).earliest()?.offset();
    Some(
        midnight
            .and_local_timezone(offset)
            .single()?
            .timestamp_millis(),
    )
}

fn assumed_split(total: i64) -> Tokens {
    dm_core::cursor_assumed_split(total)
}

#[cfg(test)]
fn is_account_cell(row: &Record) -> bool {
    row.tool == Tool::Cursor && row.session.as_deref() == Some(ACCOUNT_SESSION) && row.requests == 0
}

#[cfg(test)]
fn folded_model(model: &str) -> Cow<'_, str> {
    if model
        .bytes()
        .all(|byte| byte.is_ascii() && !byte.is_ascii_uppercase())
    {
        Cow::Borrowed(model)
    } else {
        Cow::Owned(model.to_lowercase())
    }
}

// Apply the subtraction only to the completed snapshot, never to cached file rows.
#[cfg(test)]
fn reconcile(rows: &mut Vec<UsageRow>) {
    let mut measured: HashMap<String, HashMap<String, i64>> = HashMap::new();
    for row in rows
        .iter()
        .map(|row| &row.record)
        .filter(|row| is_account_cell(row))
    {
        measured
            .entry(row.day.clone())
            .or_default()
            .insert(row.model.to_lowercase(), 0);
    }
    if measured.is_empty() {
        return;
    }
    for row in rows
        .iter()
        .map(|row| &row.record)
        .filter(|row| row.tool == Tool::Cursor && row.requests > 0)
    {
        if let Some(total) = measured
            .get_mut(&row.day)
            .and_then(|models| models.get_mut(folded_model(&row.model).as_ref()))
        {
            *total = total.saturating_add(row.tokens.total());
        }
    }
    rows.retain_mut(|row| {
        let row = &mut row.record;
        if !is_account_cell(row) {
            return true;
        }
        let deducted = measured[&row.day][folded_model(&row.model).as_ref()];
        if deducted == 0 {
            return true;
        }
        let residual = row.tokens.total() - deducted;
        if residual <= 0 {
            return false;
        }
        row.tokens = assumed_split(residual);
        true
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn fixture(path: &Path, data: &Value) {
        fs::write(path, data.to_string()).unwrap();
    }

    #[test]
    fn exact_turn_models_take_precedence_and_keep_request_and_token_attribution() {
        let dir = tempfile::tempdir().unwrap();
        let usage = dir.path().join("usage.json");
        fixture(
            &dir.path().join("meta.json"),
            &json!({
                "sessionId": "s1", "workspacePaths": ["/home/test/project"], "updatedAtMs": 1_796_630_400_000_i64
            }),
        );
        fixture(
            &usage,
            &json!({
                "session": { "primaryModelId": "summary-model", "inputTokens": 1000 },
                "turns": [
                    {"turnNumber": 2, "modelCalls": 4, "inputTokens": 500, "modelUsage": {
                        "grok-4.7": {"inputTokens": 20, "outputTokens": 3, "cachedReadTokens": 5, "cacheCreationTokens": 7, "reasoningTokens": 2, "modelCalls": 2},
                        "composer-2.5": {"inputTokens": 8, "outputTokens": 2, "cachedReadTokens": 10, "cacheCreationTokens": 8}
                    }},
                    {"turnId": "fallback", "inputTokens": 5, "modelCalls": 1}
                ]
            }),
        );
        let parsed = parse(&usage).unwrap();
        assert_eq!(parsed.records.len(), 3);
        let find = |model| {
            &parsed
                .records
                .iter()
                .find(|(_, row)| row.model == model)
                .unwrap()
                .1
        };
        let grok = find("grok-4.7");
        assert_eq!(
            grok.tokens,
            Tokens {
                input_other: 8,
                output: 3,
                input_cache_read: 5,
                input_cache_creation: 7,
            }
        );
        assert_eq!(grok.requests, 2);
        assert_eq!(grok.time, 1_796_630_400_000);
        assert_eq!(grok.workspace_key, "/home/test/project");
        assert_eq!(grok.native_id.as_deref(), Some("grok:s1:2:grok-4.7"));
        let composer = find("composer-2.5");
        assert_eq!(
            composer.tokens,
            Tokens {
                input_other: 0,
                output: 2,
                input_cache_read: 8,
                input_cache_creation: 0,
            }
        );
        assert_eq!(composer.requests, 4);
        assert_eq!(find("summary-model").tokens.total(), 5);
    }

    #[test]
    fn account_overlap_is_clamped_and_matched_by_local_day_and_case_insensitive_model() {
        let dir = tempfile::tempdir().unwrap();
        let usage = dir.path().join("usage.json");
        let cache = dir.path().join("cursor-usage.json");
        let day = "2026-12-07";
        fixture(
            &usage,
            &json!({
                "sessionId": "s1", "updatedAt": local_midnight(day).unwrap(),
                "session": {"modelUsage": { "grok-4.7": {"inputTokens": 31}, "composer-2.5": {"outputTokens": 20} }}
            }),
        );
        fixture(
            &cache,
            &json!({
                "available": true, "fetchedAt": "2026-12-08T13:00:00Z", "cells": [
                    {"day": day, "model": "GROK-4.7", "tokens": 46, "costUsd": 99},
                    {"day": day, "model": "COMPOSER-2.5", "tokens": 10},
                    {"day": day, "model": "auto", "tokens": 14},
                    {"day": "2026-12-08", "model": "grok-4.7", "tokens": 27}
                ]
            }),
        );
        let mut rows: Vec<_> = parse(&usage)
            .unwrap()
            .records
            .into_iter()
            .chain(parse_cache(&cache).unwrap().records)
            .map(|(_, record)| UsageRow {
                key: Vec::new(),
                record,
                session_key: None,
            })
            .collect();
        reconcile(&mut rows);
        let exact: Vec<_> = rows
            .iter()
            .map(|row| &row.record)
            .filter(|row| row.requests > 0)
            .collect();
        assert_eq!(exact.len(), 2);
        assert_eq!(exact.iter().map(|row| row.tokens.total()).sum::<i64>(), 51);
        let cloud: Vec<_> = rows
            .iter()
            .map(|row| &row.record)
            .filter(|row| row.requests == 0)
            .collect();
        assert_eq!(cloud.len(), 3);
        let residual = cloud.iter().find(|row| row.model == "GROK-4.7").unwrap();
        assert_eq!(
            residual.tokens,
            Tokens {
                input_other: 1,
                output: 0,
                input_cache_read: 14,
                input_cache_creation: 0,
            }
        );
        assert!(residual.metadata.cost_estimated);
        assert_eq!(
            cloud
                .iter()
                .find(|row| row.model == "auto")
                .unwrap()
                .tokens
                .total(),
            14
        );
        assert_eq!(
            cloud
                .iter()
                .find(|row| row.day == "2026-12-08")
                .unwrap()
                .tokens
                .total(),
            27
        );
    }
}
