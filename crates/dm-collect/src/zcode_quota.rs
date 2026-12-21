//! Read-only access to the plan balance that `ZCode` writes into its log.
//!
//! `ZCode` logs the full response of its plan balance request. The log is `ZCode`'s
//! internal format and has no documentation, so a line this build does not
//! recognise is skipped rather than guessed.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::{DateTime, Duration, Local, NaiveDateTime, TimeZone};
use serde_json::Value;

/// The request whose response carries the plan balance.
const BALANCE_PATH: &str = "/zcode-plan/billing/balance";
/// How long a recorded response is still used. `ZCode` records one only while
/// it runs, so an older response says little about the plan now.
const LOOKBACK_MS: i64 = 24 * 3_600_000;
/// `ZCode` writes one log per day, so today's and yesterday's cover the lookback.
const LOOKBACK_DAYS: i64 = 1;
/// `ZCode` asks for the balance every so often while it runs, so the end of a
/// day's log usually holds the latest response.
const TAIL_BYTES: i64 = 4 * 1024 * 1024;

/// One balance of a `ZCode` plan, counted in the plan's own unit.
#[derive(Clone, Debug, PartialEq)]
pub struct ZcodePlanBalance {
    /// Name of the plan the balance belongs to.
    pub plan_name: String,
    /// What the balance is for, such as a model name.
    pub name: String,
    /// How the plan renews it. A `one_time` balance is granted once and does not
    /// renew.
    pub period: String,
    /// What the amounts count, such as `token`.
    pub unit: String,
    pub total: f64,
    pub used: f64,
    pub remaining: f64,
    /// Milliseconds since the Unix epoch.
    pub period_start: Option<i64>,
    /// Milliseconds since the Unix epoch. A `one_time` balance runs out here.
    pub period_end: Option<i64>,
}

/// The most recent plan balance `ZCode` recorded.
#[derive(Clone, Debug, PartialEq)]
pub struct ZcodePlanReading {
    /// Milliseconds since the Unix epoch, taken from the server's clock.
    pub observed_at: i64,
    /// Plans in the response, including ones that carry no balance.
    pub plan_count: usize,
    pub balances: Vec<ZcodePlanBalance>,
}

/// Where `ZCode` writes its daily logs below a source root.
#[must_use]
pub fn logs_dir(root: &Path) -> PathBuf {
    root.join("v2").join("logs")
}

/// The most recent plan balance `ZCode` recorded, when it is less than a day
/// old. Blocks on file reads, so call it off the async runtime.
///
/// # Errors
///
/// Returns an error when a log file exists but cannot be read.
pub fn read_latest_plan_balance(logs_dir: &Path, now_ms: i64) -> Result<Option<ZcodePlanReading>> {
    let Some(today) = DateTime::from_timestamp_millis(now_ms) else {
        return Ok(None);
    };
    let today = today.with_timezone(&Local).date_naive();
    for days_ago in 0..=LOOKBACK_DAYS {
        let Some(date) = today.checked_sub_signed(Duration::days(days_ago)) else {
            break;
        };
        let path = logs_dir.join(format!("{}.log", date.format("%Y-%m-%d")));
        if !path.is_file() {
            continue;
        }
        // The end of the file holds the latest responses; the whole file is read
        // only when its end holds none and the file actually exceeded the tail.
        let file_len = std::fs::metadata(&path)
            .ok()
            .and_then(|meta| i64::try_from(meta.len()).ok())
            .unwrap_or(i64::MAX);
        for tail_only in [true, false] {
            if !tail_only && file_len <= TAIL_BYTES {
                break;
            }
            let text = read_log(&path, tail_only)?;
            if let Some(reading) = latest_in(&text) {
                // Every response further back is older, so there is no reason
                // to keep looking.
                let recent = now_ms - reading.observed_at <= LOOKBACK_MS;
                return Ok(recent.then_some(reading));
            }
        }
    }
    Ok(None)
}

fn read_log(path: &Path, tail_only: bool) -> Result<String> {
    let mut file = File::open(path)?;
    let len = i64::try_from(file.metadata()?.len()).unwrap_or(i64::MAX);
    let mut cut = false;
    if tail_only && len > TAIL_BYTES {
        file.seek(SeekFrom::End(-TAIL_BYTES))?;
        cut = true;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    // A read that starts inside a line drops that partial first line.
    let text = if cut {
        text.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        text.as_ref()
    };
    Ok(text.to_owned())
}

fn latest_in(text: &str) -> Option<ZcodePlanReading> {
    text.lines()
        .rev()
        .filter(|line| line.contains(BALANCE_PATH))
        .find_map(parse_response)
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn millis(value: &Value, key: &str) -> Option<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|seconds| *seconds > 0)
        .and_then(|seconds| seconds.checked_mul(1000))
}

fn amount(value: &Value, key: &str) -> Option<f64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
}

/// The moment of a response: the server's clock, or else the time written at
/// the start of the log line.
fn observed_at(line: &str, data: &Value) -> Option<i64> {
    if let Some(at) = millis(data, "server_time") {
        return Some(at);
    }
    let stamped = line.strip_prefix('[')?.split_once(']')?.0;
    let clock = NaiveDateTime::parse_from_str(stamped, "%Y-%m-%d %H:%M:%S%.f").ok()?;
    Local
        .from_local_datetime(&clock)
        .single()
        .map(|local| local.timestamp_millis())
}

/// The response object of a log line. The text before it is free-form, so each
/// opening brace is tried as the start.
fn response_object(line: &str) -> Option<Value> {
    line.match_indices('{')
        .find_map(|(at, _)| serde_json::from_str(line[at..].trim_end()).ok())
}

/// Names of the plans and renewal periods of their entitlements, both by id.
fn plan_index(plans: &[Value]) -> (HashMap<&str, &str>, HashMap<&str, &str>) {
    let mut names = HashMap::new();
    let mut periods = HashMap::new();
    for plan in plans {
        let user_plan_id = plan.get("user_plan_id").and_then(Value::as_str);
        if let (Some(id), Some(name)) = (user_plan_id, text(plan, "name")) {
            names.insert(id, name);
        }
        for entitlement in plan
            .get("entitlements")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let (Some(id), Some(period)) = (
                entitlement.get("entitlement_id").and_then(Value::as_str),
                text(entitlement, "period"),
            ) {
                periods.insert(id, period);
            }
        }
    }
    (names, periods)
}

fn parse_balance(
    balance: &Value,
    names: &HashMap<&str, &str>,
    periods: &HashMap<&str, &str>,
) -> Option<ZcodePlanBalance> {
    let by_id = |key: &str, index: &HashMap<&str, &str>| {
        balance
            .get(key)
            .and_then(Value::as_str)
            .and_then(|id| index.get(id).copied())
            .map(str::to_owned)
            .unwrap_or_default()
    };
    let total = amount(balance, "total_units").filter(|total| *total > 0.0)?;
    let used = amount(balance, "used_units")?;
    Some(ZcodePlanBalance {
        plan_name: by_id("user_plan_id", names),
        name: text(balance, "show_name").unwrap_or_default().to_owned(),
        period: by_id("entitlement_id", periods),
        unit: text(balance, "unit_type").unwrap_or_default().to_owned(),
        total,
        used,
        remaining: amount(balance, "available_units")
            .or_else(|| amount(balance, "remaining_units"))
            .unwrap_or((total - used).max(0.0)),
        period_start: millis(balance, "period_start"),
        period_end: millis(balance, "period_end").or_else(|| millis(balance, "expires_at")),
    })
}

fn parse_response(line: &str) -> Option<ZcodePlanReading> {
    let value = response_object(line)?;
    if value.get("success").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if value
        .pointer("/payload/code")
        .is_some_and(|code| code.as_i64() != Some(0))
    {
        return None;
    }
    if !text(&value, "url").is_some_and(|url| url.contains(BALANCE_PATH)) {
        return None;
    }
    let data = value.pointer("/payload/data")?;
    let plans = data.get("plans").and_then(Value::as_array)?;
    let balances = data.get("balances").and_then(Value::as_array)?;
    let (names, periods) = plan_index(plans);
    Some(ZcodePlanReading {
        observed_at: observed_at(line, data)?,
        plan_count: plans.len(),
        balances: balances
            .iter()
            .filter_map(|balance| parse_balance(balance, &names, &periods))
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    const HOUR_MS: i64 = 3_600_000;

    /// A fixed moment: 13:00 where the machine keeps local time.
    fn now() -> i64 {
        DateTime::parse_from_rfc3339("2026-12-19T05:00:00Z")
            .map(|at| at.timestamp_millis())
            .expect("a fixed moment")
    }

    /// The name of the log of the day `days` before the day of [`now`].
    fn log_name(days: i64) -> String {
        let today = DateTime::from_timestamp_millis(now())
            .map(|at| at.with_timezone(&Local).date_naive())
            .expect("a date");
        today
            .checked_sub_signed(Duration::days(days))
            .map(|date| format!("{}.log", date.format("%Y-%m-%d")))
            .expect("a date")
    }

    /// The clock written at the start of a log line, `ms` before [`now`].
    fn stamp(ms: i64) -> String {
        DateTime::from_timestamp_millis(now() - ms)
            .map(|at| {
                at.with_timezone(&Local)
                    .format("%Y-%m-%d %H:%M:%S%.f")
                    .to_string()
            })
            .expect("a clock time")
    }

    fn plan() -> serde_json::Value {
        serde_json::json!([{
            "user_plan_id": "upl_1",
            "name": "ZCODE WEEKEND BUILD",
            "status": "active",
            "entitlements": [{
                "entitlement_id": "ent_1",
                "show_name": "GLM-5.4",
                "unit_type": "token",
                "period": "one_time",
            }],
        }])
    }

    fn balance() -> serde_json::Value {
        serde_json::json!([{
            "user_plan_id": "upl_1",
            "entitlement_id": "ent_1",
            "show_name": "GLM-5.4",
            "unit_type": "token",
            "total_units": 100_000_000,
            "used_units": 90_630_953,
            "remaining_units": 9_369_047,
            "available_units": 9_369_047,
            "period_start": 1_796_382_652,
            "period_end": 1_796_605_200,
            "expires_at": 1_796_605_200,
        }])
    }

    /// A logged response recorded `ms` before [`now`], carrying `data` and the
    /// given inner result code.
    fn logged(ms_ago: i64, data: &serde_json::Value, inner_code: i64) -> String {
        format!(
            "[{}] [info] [pid:2] [usage-stats] billing/balance 请求完成 {}",
            stamp(ms_ago),
            serde_json::json!({
                "code": 0,
                "payload": { "code": inner_code, "data": data },
                "success": true,
                "url": "https://zcode.z.ai/api/v1/zcode-plan/billing/balance",
            })
        )
    }

    /// A successful logged response recorded `ms` before [`now`].
    fn response(ms_ago: i64, plans: &serde_json::Value, balances: &serde_json::Value) -> String {
        logged(
            ms_ago,
            &serde_json::json!({
                "server_time": (now() - ms_ago) / 1000,
                "plans": plans,
                "balances": balances,
            }),
            0,
        )
    }

    fn write(dir: &Path, name: &str, lines: &[String]) {
        fs::write(dir.join(name), lines.join("\n")).expect("log");
    }

    #[test]
    fn the_latest_response_wins_and_yesterday_is_read_when_today_has_none() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let other_plan = serde_json::json!([{ "user_plan_id": "upl_0", "name": "OTHER PLAN" }]);
        let none = serde_json::json!([]);
        write(
            dir.path(),
            &log_name(0),
            &["[info] unrelated line".to_owned()],
        );
        write(
            dir.path(),
            &log_name(1),
            &[
                response(3 * HOUR_MS, &other_plan, &none),
                response(23 * HOUR_MS, &plan(), &balance()),
            ],
        );

        let reading = read_latest_plan_balance(dir.path(), now())?.expect("a reading");
        // The last line wins even though the line before it carries a later clock.
        assert_eq!(reading.observed_at, now() - 23 * HOUR_MS);
        assert_eq!(reading.plan_count, 1);
        let [balance] = reading.balances.as_slice() else {
            panic!("one balance is read");
        };
        assert_eq!(balance.plan_name, "ZCODE WEEKEND BUILD");
        assert_eq!(balance.name, "GLM-5.4");
        assert_eq!(balance.period, "one_time");
        assert_eq!(balance.unit, "token");
        assert_eq!(balance.total, 100_000_000.0);
        assert_eq!(balance.used, 90_630_953.0);
        assert_eq!(balance.remaining, 9_369_047.0);
        assert_eq!(balance.period_start, Some(1_796_382_652_000));
        assert_eq!(balance.period_end, Some(1_796_605_200_000));
        Ok(())
    }

    #[test]
    fn a_response_without_a_plan_is_still_a_reading() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let none = serde_json::json!([]);
        write(dir.path(), &log_name(0), &[response(HOUR_MS, &none, &none)]);
        let reading = read_latest_plan_balance(dir.path(), now())?.expect("a reading");
        assert_eq!(reading.plan_count, 0);
        assert_eq!(reading.balances, [] as [ZcodePlanBalance; 0]);
        Ok(())
    }

    #[test]
    fn failed_requests_and_responses_older_than_a_day_are_ignored() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let failed = format!(
            "[{}] [info] billing/balance {}",
            stamp(HOUR_MS),
            serde_json::json!({
                "success": false,
                "url": "https://zcode.z.ai/api/v1/zcode-plan/billing/balance",
            })
        );
        // The request itself succeeded, but the server reported an error.
        let refused = logged(
            HOUR_MS,
            &serde_json::json!({ "plans": plan(), "balances": balance() }),
            500,
        );
        write(dir.path(), &log_name(0), &[failed, refused]);
        write(
            dir.path(),
            &log_name(1),
            &[response(25 * HOUR_MS, &plan(), &balance())],
        );
        assert_eq!(read_latest_plan_balance(dir.path(), now())?, None);
        Ok(())
    }

    #[test]
    fn a_long_log_is_searched_beyond_its_tail() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let padding = format!("{}\n", "x".repeat(1024)).repeat(5000);
        let lines = format!("{padding}{}", response(HOUR_MS, &plan(), &balance()));
        fs::write(dir.path().join(log_name(0)), lines).expect("log");
        assert!(read_latest_plan_balance(dir.path(), now())?.is_some());
        Ok(())
    }

    #[test]
    fn the_log_line_time_is_used_when_the_response_has_no_server_time() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let line = logged(
            30 * 60_000,
            &serde_json::json!({ "plans": plan(), "balances": balance() }),
            0,
        );
        write(dir.path(), &log_name(0), &[line]);
        let reading = read_latest_plan_balance(dir.path(), now())?.expect("a reading");
        assert_eq!(reading.observed_at, now() - 30 * 60_000);
        Ok(())
    }

    #[test]
    fn without_logs_there_is_no_reading() -> Result<()> {
        let dir = tempfile::tempdir()?;
        assert_eq!(read_latest_plan_balance(dir.path(), now())?, None);
        Ok(())
    }
}
