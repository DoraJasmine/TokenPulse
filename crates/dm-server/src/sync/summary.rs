use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{self, Write};
use std::path::Path;

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Days, Local, NaiveDate, SecondsFormat, TimeZone, Utc};
use dm_core::{Record, RecordMetadata, Tokens, Tool, model_display, model_pricing_key};
use dm_store::{Filter, RecordPage};
use ring::{aead, hmac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::ws_crypt;
use crate::quota::registry;
use crate::{app_settings::SyncSettings, usage::UsageState};

const VERSION: u8 = 7;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_REQUESTS: usize = 25_000;
const MAX_QUOTA_POINTS: usize = 50_000;
const MAX_WIRE_REQUESTS: usize = 100_000;
const MAX_CELLS: usize = 120_000;
const MAX_WORKSPACES: usize = 20_000;
const MAX_DAYS: usize = 6_000;
const MAX_COUNT: i64 = (1 << 53) - 1;
const MAX_VALUE: f64 = 1e15;
const MAX_TIME: i64 = 253_402_300_799_999;
const MAX_MODEL: usize = 512;
const MAX_PATH: usize = 4096;

type DayBuckets<T> = BTreeMap<String, BTreeMap<String, T>>;
type CoverageKey<'a> = (NaiveDate, &'a str, &'a str);

#[derive(Default)]
struct Coverage {
    tokens: Tokens,
    requests: i64,
    replaces_day: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Summary {
    version: u8,
    pub(crate) device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generated_at: Option<WireTime>,
    #[serde(rename = "usageWaterMark", skip_serializing_if = "Option::is_none")]
    usage_watermark: Option<WireTime>,
    updated_range: Option<DayRange>,
    days: DayBuckets<BTreeMap<String, Cell>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    requests: Vec<Request>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    requests_days: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    ws_daily: DayBuckets<WorkspaceBuckets>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    ws_names: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    ws_keys: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    ws_enc_names: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ws_salt: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<ToolMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codex_quota: Option<QuotaSnapshot>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    quotas: Vec<QuotaEntry>,
    #[serde(
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "quota_usage"
    )]
    quota_usage: Vec<QuotaBin>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    quota_samples: Vec<QuotaSample>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum WireTime {
    Millis(i64),
    Iso(String),
}

impl WireTime {
    fn time(&self) -> Option<DateTime<Utc>> {
        let at = match self {
            Self::Millis(ms) => instant(*ms)?,
            Self::Iso(value) if value.len() <= 40 => {
                DateTime::parse_from_rfc3339(value).ok()?.to_utc()
            }
            Self::Iso(_) => return None,
        };
        instant(at.timestamp_millis()).map(|_| at)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DayRange {
    start: String,
    end: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum WorkspaceBuckets {
    BySlot(BTreeMap<String, Cell>),
    Flat(Box<Cell>),
}

#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize)]
#[serde(default)]
struct Amounts {
    o: i64,
    cr: i64,
    cc: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cs: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cl: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    c: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    up: Option<i64>,
}

impl Amounts {
    fn tokens(self, input: i64) -> Tokens {
        Tokens {
            input_other: input,
            output: self.o,
            input_cache_read: self.cr,
            input_cache_creation: self.cc,
        }
    }

    fn from_record(record: &Record, cost: Option<f64>, unpriced: bool) -> Self {
        Self {
            o: record.tokens.output,
            cr: record.tokens.input_cache_read,
            cc: record.tokens.input_cache_creation,
            cs: record.cache_creation_short,
            cl: record.cache_creation_long,
            c: cost,
            up: unpriced.then_some(record.requests.max(1)),
        }
    }

    fn valid(self, input: i64) -> bool {
        [
            input,
            self.o,
            self.cr,
            self.cc,
            self.cs.unwrap_or(0),
            self.cl.unwrap_or(0),
            self.up.unwrap_or(0),
        ]
        .into_iter()
        .all(valid_count)
            && self.c.is_none_or(valid_value)
    }
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
struct Cell {
    i: i64,
    #[serde(flatten)]
    amounts: Amounts,
    #[serde(skip_serializing_if = "Option::is_none")]
    req: Option<i64>,
    #[serde(default)]
    credits: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    lat: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ft: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fc: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fa: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dur: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    so: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sd: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<String>,
}

impl Cell {
    fn add(&mut self, record: &Record, cost: Option<f64>, unpriced: bool) {
        self.i = self.i.saturating_add(record.tokens.input_other);
        self.amounts.o = self.amounts.o.saturating_add(record.tokens.output);
        self.amounts.cr = self
            .amounts
            .cr
            .saturating_add(record.tokens.input_cache_read);
        self.amounts.cc = self
            .amounts
            .cc
            .saturating_add(record.tokens.input_cache_creation);
        add_count(&mut self.amounts.cs, record.cache_creation_short);
        add_count(&mut self.amounts.cl, record.cache_creation_long);
        if unpriced {
            add_count(&mut self.amounts.up, Some(record.requests.max(1)));
        }
        self.amounts.c = if self.req.is_none() {
            cost
        } else {
            self.amounts.c.zip(cost).map(|(a, b)| a + b)
        };
        add_count(&mut self.req, Some(record.requests));
        self.credits += record.metadata.credits;
        if let Some((speed_out, speed_dur)) = dm_core::speed_contribution(
            record.tokens.output,
            record.metadata.duration_ms,
            record.metadata.latency_ms,
            record.metadata.first_token_ms,
        ) {
            add_count(&mut self.so, Some(speed_out));
            add_count(&mut self.sd, Some(speed_dur));
        }
        if let Some((ft, count, approx)) = dm_core::ttft_contribution(
            record.metadata.first_token_ms,
            record.requests,
            record.metadata.estimated_requests,
            record.metadata.ttft_approx,
        ) {
            add_count(&mut self.ft, Some(ft));
            add_count(&mut self.fc, Some(count));
            add_count(&mut self.fa, Some(approx));
        }
    }

    fn valid(&self) -> bool {
        self.amounts.valid(self.i)
            && valid_value(self.credits)
            && [
                self.req, self.lat, self.ft, self.fc, self.fa, self.dur, self.so, self.sd,
            ]
            .into_iter()
            .flatten()
            .all(valid_count)
            && optional_text(self.mr.as_deref(), MAX_MODEL)
            && optional_text(self.tool.as_deref(), 64)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Request {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    i: Option<String>,
    t: i64,
    l: String,
    m: String,
    #[serde(default)]
    iv: i64,
    #[serde(flatten)]
    amounts: Amounts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    w: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    d: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    la: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ft: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ta: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    du: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    re: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    e: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    s: Option<String>,
}

impl Request {
    fn day(&self) -> Option<NaiveDate> {
        match &self.d {
            Some(day) => parse_day(day),
            None => Some(instant(self.t)?.with_timezone(&Local).date_naive()),
        }
    }

    fn valid(&self) -> bool {
        self.t > 0
            && instant(self.t).is_some()
            && valid_text(&self.l, 160)
            && valid_text(&self.m, MAX_MODEL)
            && optional_text(self.i.as_deref(), 200)
            && optional_text(self.mr.as_deref(), MAX_MODEL)
            && optional_text(self.re.as_deref(), 32)
            && optional_text(self.s.as_deref(), 300)
            && self.w.as_deref().is_none_or(valid_slot)
            && self.d.as_deref().is_none_or(|day| {
                parse_day(day).is_some_and(|day| {
                    instant(self.t)
                        .is_some_and(|time| (day - time.date_naive()).num_days().abs() <= 1)
                })
            })
            && self.amounts.valid(self.iv)
            && valid_value(self.e)
            && [self.la, self.ft, self.du]
                .into_iter()
                .flatten()
                .all(valid_count)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ToolMeta {
    id: String,
    available: bool,
    home: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

pub(super) struct PeerRow {
    pub(super) record: Record,
    pub(super) cost_cny: Option<f64>,
    pub(super) from_detail: bool,
    pub(super) unknown_cost: bool,
    pub(super) unpriced_requests: i64,
    pub(super) speed: Option<(i64, i64)>,
    pub(super) ttft: Option<(i64, i64, i64)>,
}

#[expect(
    clippy::too_many_lines,
    reason = "Publishes complete sync summary snapshot across tools, workspaces, details, and quotas"
)]
pub(super) fn build(
    usage: &UsageState,
    settings: &SyncSettings,
    device_id: &str,
    salt: &str,
) -> Result<Summary> {
    let now = Local::now();
    let generated_at = WireTime::Iso(iso(now.to_utc()));
    let snapshot = usage.snapshot();
    let privacy = &settings.privacy;
    let workspace_mode = privacy.share_usage && privacy.workspace_mode != "none";
    let auto = privacy.workspace_mode == "auto";
    let workspace_auth = (workspace_mode && !salt.is_empty()).then(|| hmac_key(salt));
    let crypt = (workspace_auth.is_some() && auto)
        .then(|| ws_crypt::derive_key(&settings.workspace_secret))
        .flatten();
    let mut summary = Summary {
        version: VERSION,
        device: settings.device_name.clone(),
        device_id: Some(device_id.to_owned()),
        generated_at: Some(generated_at.clone()),
        usage_watermark: privacy.share_usage.then_some(generated_at),
        ws_salt: workspace_auth.as_ref().map(|_| salt.to_owned()),
        ..Summary::default()
    };
    let mut used_tools = [false; Tool::ALL.len()];
    let mut used_kettu_tools = BTreeSet::new();
    if privacy.share_usage {
        let query = usage.query();
        let pricing = query.current_pricing()?;
        let reader = query.reader();
        let filter = Filter::default();
        let mut position = RecordPage::Offset(0);
        let mut known_total = None;
        let mut builder = PublishRows {
            summary: &mut summary,
            min_detail: now
                .date_naive()
                .checked_sub_days(Days::new(6))
                .context("invalid sync clock")?,
            today: now.date_naive(),
            min_quota_time: now.timestamp_millis() - 35 * 86_400_000,
            detail: BTreeMap::new(),
            detail_count: 0,
            quota: BTreeMap::new(),
            slots: HashMap::new(),
            used_tools: &mut used_tools,
            used_kettu_tools: &mut used_kettu_tools,
            ws_key: workspace_auth.as_ref(),
            ws_crypt: crypt.as_ref(),
            share_names: auto,
            share_details: privacy.share_request_details,
            share_quotas: privacy.share_quotas,
        };
        loop {
            let page = reader.records_with_total(&filter, 1024, position, &pricing, known_total)?;
            known_total = Some(page.total);
            for row in page.rows {
                builder.add(
                    &row.record,
                    row.quote.cost_cny,
                    row.quote.unpriced_requests > 0,
                )?;
            }
            let Some(cursor) = page.next_cursor else {
                break;
            };
            position = RecordPage::After(cursor);
        }
        builder.finish();
        if let (Some((start, _)), Some((end, _))) = (
            summary.days.first_key_value(),
            summary.days.last_key_value(),
        ) {
            summary.updated_range = Some(DayRange {
                start: start.clone(),
                end: end.clone(),
            });
        }
    }
    let kettu_labels = crate::usage_paths::kettu_agent_labels();
    summary.tools = Tool::ALL
        .into_iter()
        .zip(used_tools)
        .map(|(tool, used)| {
            let roots = snapshot.source_roots.get(&tool);
            let available = used
                || roots.is_some_and(|roots| roots.iter().any(|root| Path::new(root).is_dir()));
            let home = if privacy.share_tool_paths && auto {
                roots
                    .and_then(|roots| roots.first())
                    .filter(|root| valid_text(root, MAX_PATH))
                    .cloned()
            } else {
                None
            };
            ToolMeta {
                id: tool.id().to_owned(),
                available,
                home,
                label: None,
            }
        })
        .collect();
    for (_, key) in crate::usage_paths::kettu_tool_keys_from_roots(&snapshot.source_roots) {
        used_kettu_tools.insert(key);
    }
    for key in used_kettu_tools {
        summary.tools.push(ToolMeta {
            label: Some(crate::usage_paths::display_tool_label(&key, &kettu_labels)),
            id: key,
            available: true,
            home: None,
        });
    }
    if privacy.share_quotas {
        summary.add_quotas(&snapshot.data_dir, now.to_utc());
    }
    summary.validate()?;
    summary.fit_wire_limit()?;
    Ok(summary)
}

struct PublishRows<'a> {
    summary: &'a mut Summary,
    min_detail: NaiveDate,
    today: NaiveDate,
    min_quota_time: i64,
    detail: BTreeMap<String, Option<Vec<Request>>>,
    detail_count: usize,
    quota: BTreeMap<(i64, String, Option<String>, String, String), Cell>,
    slots: HashMap<String, String>,
    used_tools: &'a mut [bool; Tool::ALL.len()],
    used_kettu_tools: &'a mut BTreeSet<String>,
    ws_key: Option<&'a hmac::Key>,
    ws_crypt: Option<&'a aead::LessSafeKey>,
    share_names: bool,
    share_details: bool,
    share_quotas: bool,
}

impl PublishRows<'_> {
    #[expect(
        clippy::too_many_lines,
        reason = "Accumulates daily, workspace, detail, and quota usage bins from one record stream"
    )]
    fn add(&mut self, record: &Record, cost: f64, unpriced: bool) -> Result<()> {
        let Some(day) = parse_day(&record.day) else {
            return Ok(());
        };
        let cost = if record.metadata.credits > 0.0 {
            Some(0.0)
        } else {
            valid_value(cost).then_some(cost)
        };
        let model = if valid_text(&record.model, MAX_MODEL) {
            record.model.as_str()
        } else {
            "unknown"
        };
        let resolved =
            valid_text(&record.model_resolved, MAX_MODEL).then_some(record.model_resolved.as_str());
        if let Some(index) = Tool::ALL.iter().position(|tool| *tool == record.tool) {
            self.used_tools[index] = true;
        }
        let tool_key = record.tool_key();
        if record.metadata.tool_instance.is_some() {
            self.used_kettu_tools.insert(tool_key.clone());
        }
        self.add_daily(record, &tool_key, model, resolved, cost, unpriced);

        let slot = if let Some(hmac) = self.ws_key {
            let key = record.workspace_key.as_str();
            let slot = match key {
                "" | "__unknown__" => "unknown",
                "__legacy__" => "legacy",
                workspace => match self.slots.entry(workspace.to_owned()) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut().as_str(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let slot = ws_crypt::slot(hmac, workspace);
                        if let Some(crypt) = self.ws_crypt {
                            if valid_text(workspace, MAX_PATH) {
                                self.summary
                                    .ws_keys
                                    .insert(slot.clone(), ws_crypt::encrypt(crypt, workspace)?);
                                if valid_text(&record.workspace_name, MAX_PATH) {
                                    self.summary.ws_enc_names.insert(
                                        slot.clone(),
                                        ws_crypt::encrypt(crypt, &record.workspace_name)?,
                                    );
                                }
                            }
                        } else if self.share_names
                            && let Some(name) =
                                bare_name(&record.workspace_name).or_else(|| bare_name(workspace))
                        {
                            self.summary.ws_names.insert(slot.clone(), name.to_owned());
                        }
                        entry.insert(slot).as_str()
                    }
                },
            };
            let level = self
                .summary
                .ws_daily
                .entry(record.day.clone())
                .or_default()
                .entry(tool_key.clone())
                .or_insert_with(|| WorkspaceBuckets::BySlot(BTreeMap::new()));
            if let WorkspaceBuckets::BySlot(level) = level {
                level
                    .entry(slot.to_owned())
                    .or_default()
                    .add(record, cost, unpriced);
            }
            Some(slot)
        } else {
            None
        };
        // Own the slot only for the detail rows that actually use it.
        let detailed = self.share_details && (self.min_detail..=self.today).contains(&day);
        let slot = if detailed {
            slot.map(str::to_owned)
        } else {
            None
        };

        if self.share_quotas && record.time >= self.min_quota_time {
            let minute = record.time.div_euclid(60_000) * 60_000;
            if self.quota.len() < MAX_QUOTA_POINTS
                || self
                    .quota
                    .first_key_value()
                    .is_some_and(|(key, _)| key.0 == minute)
            {
                let model_provider = record
                    .metadata
                    .model_provider
                    .as_deref()
                    .filter(|p| valid_text(p, 64))
                    .map(str::to_owned);
                self.quota
                    .entry((
                        minute,
                        tool_key.clone(),
                        model_provider,
                        model.to_owned(),
                        resolved.unwrap_or(model).to_owned(),
                    ))
                    .or_default()
                    .add(record, cost, unpriced);
            }
        }
        if detailed {
            self.add_detail(record, &tool_key, model, resolved, cost, unpriced, slot);
        }
        Ok(())
    }

    fn add_daily(
        &mut self,
        record: &Record,
        tool_key: &str,
        model: &str,
        resolved: Option<&str>,
        cost: Option<f64>,
        unpriced: bool,
    ) {
        let daily = self
            .summary
            .days
            .entry(record.day.clone())
            .or_default()
            .entry(tool_key.to_owned())
            .or_default()
            .entry(model.to_owned())
            .or_default();
        if daily.req.is_none() {
            daily.mr = resolved
                .filter(|resolved| *resolved != model)
                .map(str::to_owned);
        } else if daily
            .mr
            .as_deref()
            .is_some_and(|value| Some(value) != resolved)
        {
            daily.mr = None;
        }
        let (lat, _, dur) = timing(&record.metadata);
        add_count(&mut daily.lat, lat);
        add_count(&mut daily.dur, dur);
        daily.add(record, cost, unpriced);
    }

    #[expect(clippy::too_many_arguments, reason = "internal detail row builder")]
    fn add_detail(
        &mut self,
        record: &Record,
        tool_key: &str,
        model: &str,
        resolved: Option<&str>,
        cost: Option<f64>,
        unpriced: bool,
        slot: Option<String>,
    ) {
        let details = self
            .detail
            .entry(record.day.clone())
            .or_insert_with(|| Some(Vec::new()));
        let Some(rows) = details else { return };
        if record.requests != 1
            || record.metadata.estimated_requests > 0
            || instant(record.time).is_none()
            || self.detail_count == MAX_REQUESTS
        {
            // Legacy consumers infer covered days from requests themselves, so omit incomplete days entirely.
            self.detail_count -= rows.len();
            *details = None;
            return;
        }
        let (lat, ft, dur) = timing(&record.metadata);
        let request = Request {
            i: Some(request_id(record)),
            t: record.time,
            l: tool_key.to_owned(),
            m: model.to_owned(),
            iv: record.tokens.input_other,
            amounts: Amounts::from_record(record, cost, unpriced),
            w: slot,
            d: Some(record.day.clone()),
            mr: resolved
                .filter(|resolved| *resolved != model)
                .map(str::to_owned),
            la: lat,
            ft,
            ta: ft.map(|_| record.metadata.ttft_approx),
            du: dur,
            re: record.metadata.reasoning_effort.clone(),
            e: record.metadata.credits,
            s: None,
        };
        if request.valid() {
            rows.push(request);
            self.detail_count += 1;
        } else {
            self.detail_count -= rows.len();
            *details = None;
        }
    }

    fn finish(self) {
        let mut ids = HashMap::<String, usize>::new();
        for (day, rows) in self.detail {
            if let Some(mut rows) = rows.filter(|rows| !rows.is_empty()) {
                for row in &mut rows {
                    if let Some(id) = &mut row.i {
                        let count = ids.entry(id.clone()).or_default();
                        if *count > 0 {
                            *id = format!("{id}:{count}");
                        }
                        *count += 1;
                    }
                }
                self.summary.requests_days.push(day);
                self.summary.requests.append(&mut rows);
            }
        }
        self.summary.quota_usage = self
            .quota
            .into_iter()
            .rev()
            .take(MAX_QUOTA_POINTS)
            .filter_map(|((time, tool, model_provider, model, resolved), cell)| {
                Some(QuotaBin {
                    start: iso(instant(time)?),
                    tool,
                    model_provider,
                    model,
                    model_resolved: Some(resolved),
                    i: cell.i,
                    amounts: cell.amounts,
                    req: cell.req,
                })
            })
            .collect();
    }
}

pub(super) fn decode(bytes: &[u8]) -> Result<Summary> {
    ensure!(
        bytes.len() <= MAX_BYTES,
        "sync summary exceeds the size limit"
    );
    let summary: Summary = serde_json::from_slice(bytes).context("invalid sync summary JSON")?;
    summary.validate()?;
    Ok(summary)
}

impl Summary {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            (1..=VERSION).contains(&self.version),
            "unsupported sync summary version"
        );
        ensure!(
            valid_text(&self.device, 256) && optional_text(self.device_id.as_deref(), 128),
            "invalid sync device identity"
        );
        ensure!(
            [&self.generated_at, &self.usage_watermark]
                .into_iter()
                .flatten()
                .all(|time| time.time().is_some()),
            "invalid sync timestamp"
        );
        ensure!(
            self.updated_range.as_ref().is_none_or(|range| {
                parse_day(&range.start)
                    .zip(parse_day(&range.end))
                    .is_some_and(|(a, b)| a <= b)
            }),
            "invalid sync day range"
        );
        ensure!(
            self.days.len() <= MAX_DAYS && self.ws_daily.len() <= MAX_DAYS,
            "too many sync days"
        );
        ensure!(
            self.requests.len() <= MAX_WIRE_REQUESTS && self.requests_days.len() <= MAX_DAYS,
            "too many sync request rows"
        );
        ensure!(
            self.requests_days
                .iter()
                .all(|day| parse_day(day).is_some())
                && self.requests.iter().all(Request::valid),
            "invalid sync request detail"
        );
        ensure!(
            optional_text(self.ws_salt.as_deref(), 128),
            "invalid sync workspace salt"
        );
        for (map, limit) in [
            (&self.ws_names, MAX_PATH),
            (&self.ws_keys, MAX_PATH * 2),
            (&self.ws_enc_names, MAX_PATH * 2),
        ] {
            ensure!(
                map.len() <= MAX_WORKSPACES
                    && map
                        .iter()
                        .all(|(slot, value)| valid_slot(slot) && valid_text(value, limit)),
                "invalid sync workspace metadata"
            );
        }
        self.validate_buckets()?;
        self.validate_quota()
    }

    fn validate_buckets(&self) -> Result<()> {
        let mut count = 0;
        for (day, tools) in &self.days {
            ensure!(
                parse_day(day).is_some() && tools.len() <= 64,
                "invalid sync usage day"
            );
            for (tool, models) in tools {
                count += models.len();
                ensure!(
                    valid_text(tool, 64)
                        && count <= MAX_CELLS
                        && models
                            .iter()
                            .all(|(id, cell)| valid_text(id, MAX_MODEL) && cell.valid()),
                    "invalid sync model usage"
                );
            }
        }
        for (day, tools) in &self.ws_daily {
            ensure!(
                parse_day(day).is_some() && tools.len() <= MAX_WORKSPACES,
                "invalid sync workspace day"
            );
            for (key, level) in tools {
                ensure!(valid_text(key, 64), "invalid sync workspace bucket");
                match level {
                    WorkspaceBuckets::BySlot(slots) => {
                        count += slots.len();
                        ensure!(
                            count <= MAX_CELLS
                                && slots
                                    .iter()
                                    .all(|(slot, cell)| valid_slot(slot) && cell.valid()),
                            "invalid sync workspace usage"
                        );
                    }
                    WorkspaceBuckets::Flat(cell) => {
                        count += 1;
                        ensure!(
                            count <= MAX_CELLS && valid_slot(key) && cell.valid(),
                            "invalid sync workspace usage"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    fn validate_quota(&self) -> Result<()> {
        ensure!(
            self.tools.len() <= 64
                && self.tools.iter().all(|tool| valid_text(&tool.id, 64)
                    && optional_text(tool.home.as_deref(), MAX_PATH)),
            "invalid sync tools"
        );
        ensure!(
            self.quota_usage.len() <= MAX_CELLS
                && self.quota_samples.len() <= MAX_QUOTA_POINTS
                && self.quotas.len() <= 256
                && self.quota_samples.iter().all(QuotaSample::valid),
            "invalid sync quota data"
        );
        // An absent quota sample is an empty legacy interval, not a 0%/default sample.
        // QuotaUsage remains optional; its map key already carries the start minute.
        ensure!(
            self.quota_usage.iter().all(QuotaBin::valid)
                && self.codex_quota.as_ref().is_none_or(QuotaSnapshot::valid)
                && self.quotas.iter().all(QuotaEntry::valid),
            "invalid sync quota metadata"
        );
        Ok(())
    }

    fn fit_wire_limit(&mut self) -> Result<()> {
        #[derive(Default)]
        struct Size(usize);
        impl Write for Size {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                self.0 += bytes.len();
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        for trim in [Self::trim_quota, Self::trim_detail] {
            let mut size = Size::default();
            serde_json::to_writer(&mut size, &self)?;
            if size.0 <= MAX_BYTES {
                return Ok(());
            }
            trim(self);
        }
        let mut size = Size::default();
        serde_json::to_writer(&mut size, &self)?;
        ensure!(
            size.0 <= MAX_BYTES,
            "sync daily aggregates exceed the size limit"
        );
        Ok(())
    }

    fn trim_quota(&mut self) {
        self.quota_usage.clear();
        self.quota_samples.clear();
    }

    fn trim_detail(&mut self) {
        self.requests.clear();
        self.requests_days.clear();
    }

    pub(super) fn generated_at(&self) -> Option<String> {
        self.generated_at.as_ref()?.time().map(iso)
    }

    pub(super) fn content_hash(&self) -> [u8; 32] {
        #[derive(Serialize)]
        struct Fingerprint<'a> {
            version: u8,
            device: &'a str,
            device_id: &'a Option<String>,
            days: &'a DayBuckets<BTreeMap<String, Cell>>,
            requests: &'a [Request],
            requests_days: &'a [String],
            ws_daily: &'a DayBuckets<WorkspaceBuckets>,
            ws_names: &'a BTreeMap<String, String>,
            ws_keys: Vec<&'a String>,
            ws_enc_names: Vec<&'a String>,
            ws_salt: &'a Option<String>,
            tools: &'a [ToolMeta],
            codex_quota: &'a Option<QuotaSnapshot>,
            quotas: &'a [QuotaEntry],
            quota_usage: &'a [QuotaBin],
            quota_samples: &'a [QuotaSample],
        }
        let fp = Fingerprint {
            version: self.version,
            device: &self.device,
            device_id: &self.device_id,
            days: &self.days,
            requests: &self.requests,
            requests_days: &self.requests_days,
            ws_daily: &self.ws_daily,
            ws_names: &self.ws_names,
            // Encrypted values use fresh nonces. Only the HMAC slots are stable.
            ws_keys: self.ws_keys.keys().collect(),
            ws_enc_names: self.ws_enc_names.keys().collect(),
            ws_salt: &self.ws_salt,
            tools: &self.tools,
            codex_quota: &self.codex_quota,
            quotas: &self.quotas,
            quota_usage: &self.quota_usage,
            quota_samples: &self.quota_samples,
        };
        let mut digest = Sha256::new();
        if let Ok(bytes) = serde_json::to_vec(&fp) {
            digest.update(bytes);
        }
        digest.finalize().into()
    }

    /// Export daily per-tool, per-model aggregates for CC Switch bridging (`dora_bridge`).
    #[must_use]
    pub(crate) fn ccswitch_daily_rows(&self, fx_rate: f64) -> Vec<crate::ccswitch::BridgeRowInput> {
        let fx = fx_rate.max(0.01);
        let device = if self.device.trim().is_empty() {
            "peer".to_owned()
        } else {
            self.device.clone()
        };
        let mut rows = Vec::new();
        let mut covered_days: BTreeSet<String> = self.requests_days.iter().cloned().collect();

        // 1. Prefer authentic per-request rows for all days covered by `self.requests`
        //    so CC Switch preserves exact hourly distribution, request count, and speed.
        for (idx, req) in self.requests.iter().enumerate() {
            let Some(base_tool) = dm_core::base_tool_from_key(&req.l) else {
                continue;
            };
            let Some(day_date) = req.day() else {
                continue;
            };
            let day = day_date.to_string();
            covered_days.insert(day.clone());
            let resolved = req.mr.as_deref().unwrap_or(&req.m);
            let req_key = req
                .i
                .as_deref()
                .filter(|id| !id.trim().is_empty())
                .map_or_else(
                    || format!("{}:{}:{}:{idx}", req.l, req.t, req.amounts.o),
                    str::to_owned,
                );
            rows.push(crate::ccswitch::BridgeRowInput {
                device: device.clone(),
                tool: base_tool.id().to_owned(),
                model: resolved.to_owned(),
                pricing_model: Some(resolved.to_owned()),
                day,
                created_at_sec: Some(req.t / 1000),
                request_key: Some(req_key),
                session_id: req.s.clone(),
                input_tokens: req.iv,
                output_tokens: req.amounts.o,
                cache_read_tokens: req.amounts.cr,
                cache_creation_tokens: req.amounts.cc,
                total_cost_usd: req.amounts.c.unwrap_or(0.0) / fx,
                latency_ms: req.la.filter(|v| *v > 0),
                first_token_ms: req.ft.filter(|v| *v > 0),
                duration_ms: req.du.filter(|v| *v > 0),
            });
        }

        // 2. Fallback to daily aggregate cells for older days outside `requests_days`.
        for (day, tools) in &self.days {
            if covered_days.contains(day.as_str()) {
                continue;
            }
            for (tool, models) in tools {
                let Some(base_tool) = dm_core::base_tool_from_key(tool) else {
                    continue;
                };
                for (model_key, cell) in models {
                    let model = cell.mr.as_deref().unwrap_or(model_key).to_owned();
                    let req_count = cell.req.unwrap_or(1).max(1);
                    let latency_ms = cell.lat.filter(|v| *v > 0).map(|sum| sum / req_count);
                    let ft_count = cell.fc.filter(|&c| c > 0).unwrap_or(req_count);
                    let first_token_ms = cell.ft.filter(|v| *v > 0).map(|sum| sum / ft_count);
                    let duration_ms = cell.dur.filter(|v| *v > 0).map(|sum| sum / req_count);
                    rows.push(crate::ccswitch::BridgeRowInput {
                        device: device.clone(),
                        tool: base_tool.id().to_owned(),
                        model: model.clone(),
                        pricing_model: Some(model),
                        day: day.clone(),
                        created_at_sec: None,
                        request_key: None,
                        session_id: None,
                        input_tokens: cell.i,
                        output_tokens: cell.amounts.o,
                        cache_read_tokens: cell.amounts.cr,
                        cache_creation_tokens: cell.amounts.cc,
                        total_cost_usd: cell.amounts.c.unwrap_or(0.0) / fx,
                        latency_ms,
                        first_token_ms,
                        duration_ms,
                    });
                }
            }
        }
        rows
    }

    pub(crate) fn covered_tools(&self) -> std::collections::BTreeSet<Tool> {
        let mut tools = std::collections::BTreeSet::new();
        for day_tools in self.days.values() {
            for tool_id in day_tools.keys() {
                if let Some(tool) = dm_core::base_tool_from_key(tool_id) {
                    tools.insert(tool);
                }
            }
        }
        for req in &self.requests {
            if let Some(tool) = dm_core::base_tool_from_key(&req.l) {
                tools.insert(tool);
            }
        }
        for meta in &self.tools {
            if meta.available {
                if let Some(tool) = dm_core::base_tool_from_key(&meta.id) {
                    tools.insert(tool);
                }
            }
        }
        tools
    }

    pub(crate) fn peer_kettu_tool_keys(&self) -> Vec<String> {
        self.tools
            .iter()
            .filter_map(|meta| {
                dm_core::ToolKey::parse(&meta.id)
                    .filter(dm_core::ToolKey::is_sandbox)
                    .map(|k| k.as_wire())
            })
            .collect()
    }

    pub(crate) fn peer_tool_labels(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for meta in &self.tools {
            if let Some((_, Some(slug))) = dm_core::parse_tool_key(&meta.id)
                && let Some(label) = meta
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                out.insert(slug.to_owned(), label.to_owned());
            }
        }
        out
    }

    pub(super) fn rows(&self, filter: &Filter, workspace_secret: &str) -> Vec<PeerRow> {
        if filter.empty {
            return Vec::new();
        }
        if filter.from.is_some() || filter.to.is_some() || filter.session.is_some() {
            return self.timed_rows(filter, workspace_secret);
        }
        if !filter.workspace.is_empty() {
            return self.workspace_rows(filter, workspace_secret);
        }
        let mut workspaces = Workspaces::new(self, workspace_secret);
        let mut detail = BTreeMap::<CoverageKey<'_>, Coverage>::new();
        for request in &self.requests {
            if dm_core::parse_tool_key(&request.l).is_some()
                && let Some(day) = request.day()
            {
                let key = (day, request.l.as_str(), request.m.as_str());
                let coverage = detail.entry(key).or_default();
                let tokens = &mut coverage.tokens;
                let source = request.amounts.tokens(request.iv);
                tokens.input_other = tokens.input_other.saturating_add(source.input_other);
                tokens.output = tokens.output.saturating_add(source.output);
                tokens.input_cache_read = tokens
                    .input_cache_read
                    .saturating_add(source.input_cache_read);
                tokens.input_cache_creation = tokens
                    .input_cache_creation
                    .saturating_add(source.input_cache_creation);
                coverage.requests += 1;
            }
        }
        let mut rows = Vec::new();
        for (day, tools) in &self.days {
            let Some(date) = parse_day(day) else { continue };
            let Some(time) = day_noon(date) else { continue };
            for (tool_key, models) in tools {
                let Some((tool, instance)) = dm_core::parse_tool_key(tool_key) else {
                    continue;
                };
                for (model, cell) in models {
                    let key = (date, tool_key.as_str(), model.as_str());
                    if let Some(coverage) = detail.get_mut(&key) {
                        if coverage.tokens == cell.amounts.tokens(cell.i)
                            && cell.req.is_none_or(|req| req == coverage.requests)
                        {
                            coverage.replaces_day = true;
                            continue;
                        }
                    }
                    if selected(
                        filter,
                        (day, time),
                        tool_key,
                        model,
                        resolved_model(model, cell.mr.as_deref()),
                        "",
                        None,
                    ) {
                        rows.push(
                            workspaces.cell_row(day, time, tool, instance, model, None, cell),
                        );
                    }
                }
            }
        }
        for request in &self.requests {
            let Some((day, (tool, instance))) =
                request.day().zip(dm_core::parse_tool_key(&request.l))
            else {
                continue;
            };
            // A legacy sender may use a different timezone. Only add detail on top of a
            // populated daily ledger when replacing a matching aggregate.
            if !self.days.is_empty()
                && !detail
                    .get(&(day, request.l.as_str(), request.m.as_str()))
                    .is_some_and(|coverage| coverage.replaces_day)
            {
                continue;
            }
            workspaces.push_request(&mut rows, filter, request, day, tool, instance);
        }
        rows
    }

    pub(super) fn has_uncovered_daily_in_window(&self, filter: &Filter) -> bool {
        // Daily aggregates never carry session attribution, so a session drilldown can only be
        // answered from per-request details; uncovered daily cells are irrelevant to it.
        if filter.empty
            || filter.session.is_some()
            || (filter.from.is_none() && filter.to.is_none())
        {
            return false;
        }
        let min_day = filter
            .from
            .and_then(instant)
            .map(|t| t.with_timezone(&Local).date_naive());
        let max_day = filter
            .to
            .and_then(|to| instant(to.saturating_sub(1)))
            .map(|t| t.with_timezone(&Local).date_naive());
        for (day, tools) in &self.days {
            let Some(date) = parse_day(day) else { continue };
            if min_day.is_some_and(|min| date < min) || max_day.is_some_and(|max| date > max) {
                continue;
            }
            if self.requests_days.iter().any(|covered| covered == day) {
                continue;
            }
            for (tool_id, models) in tools {
                if dm_core::parse_tool_key(tool_id).is_none() {
                    continue;
                }
                if !filter.tool.is_empty() && !filter.tool.iter().any(|t| t == tool_id) {
                    continue;
                }
                if filter
                    .excluded_device_tools
                    .iter()
                    .any(|(_, hidden)| hidden == tool_id)
                {
                    continue;
                }
                for (model, cell) in models {
                    let resolved = resolved_model(model, cell.mr.as_deref());
                    let model_ok = filter.model.is_empty()
                        || filter.model.iter().any(|m| m == model || m == resolved);
                    let resolved_ok =
                        filter.resolved.is_empty() || filter.resolved.iter().any(|r| r == resolved);
                    if model_ok && resolved_ok && cell.amounts.tokens(cell.i).total() > 0 {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub(super) fn timed_rows(&self, filter: &Filter, workspace_secret: &str) -> Vec<PeerRow> {
        if filter.empty {
            return Vec::new();
        }
        let mut workspaces = Workspaces::new(self, workspace_secret);
        let mut rows = Vec::new();
        for request in &self.requests {
            if let Some((day, (tool, instance))) =
                request.day().zip(dm_core::parse_tool_key(&request.l))
            {
                workspaces.push_request(&mut rows, filter, request, day, tool, instance);
            }
        }
        rows
    }

    pub(super) fn workspace_rows(&self, filter: &Filter, workspace_secret: &str) -> Vec<PeerRow> {
        if filter.empty {
            return Vec::new();
        }
        let detailed_only = !filter.model.is_empty()
            || !filter.resolved.is_empty()
            || filter.from.is_some()
            || filter.to.is_some()
            || filter.session.is_some();
        let mut workspaces = Workspaces::new(self, workspace_secret);
        let mut rows = Vec::new();
        let mut aggregates = BTreeSet::new();
        let mut legacy_slots = BTreeSet::new();
        if !detailed_only {
            for (day, tools) in &self.ws_daily {
                let Some(date) = parse_day(day) else { continue };
                let Some(time) = day_noon(date) else { continue };
                for (key, level) in tools {
                    match level {
                        WorkspaceBuckets::BySlot(slots) => {
                            let Some((tool, instance)) = dm_core::parse_tool_key(key) else {
                                continue;
                            };
                            for (slot, cell) in slots {
                                aggregates.insert((date, key.as_str(), slot.as_str()));
                                legacy_slots.insert((key.as_str(), slot.as_str()));
                                workspaces.push_workspace_cell(
                                    &mut rows,
                                    filter,
                                    (day, time),
                                    tool,
                                    instance,
                                    slot,
                                    cell,
                                );
                            }
                        }
                        WorkspaceBuckets::Flat(cell) => {
                            if let Some(tool_key) = cell.tool.as_deref()
                                && let Some((tool, instance)) = dm_core::parse_tool_key(tool_key)
                            {
                                aggregates.insert((date, tool_key, key.as_str()));
                                legacy_slots.insert((tool_key, key.as_str()));
                                workspaces.push_workspace_cell(
                                    &mut rows,
                                    filter,
                                    (day, time),
                                    tool,
                                    instance,
                                    key,
                                    cell,
                                );
                            }
                        }
                    }
                }
            }
        }
        for request in &self.requests {
            let Some(slot) = request.w.as_deref() else {
                continue;
            };
            let Some((day, (tool, instance))) =
                request.day().zip(dm_core::parse_tool_key(&request.l))
            else {
                continue;
            };
            if !aggregates.contains(&(day, request.l.as_str(), slot))
                && (request.d.is_some() || !legacy_slots.contains(&(request.l.as_str(), slot)))
            {
                workspaces.push_request(&mut rows, filter, request, day, tool, instance);
            }
        }
        rows
    }
}

struct Workspaces<'a> {
    summary: &'a Summary,
    secret: &'a str,
    crypt: Option<aead::LessSafeKey>,
    auth: Option<hmac::Key>,
    namespace: String,
    slots: HashMap<String, (String, String)>,
}

impl<'a> Workspaces<'a> {
    fn new(summary: &'a Summary, secret: &'a str) -> Self {
        let raw_id = summary.device_id.as_deref().unwrap_or(&summary.device);
        let source: &[u8] = if summary.device_id.is_some() {
            b"id"
        } else {
            b"name"
        };
        let mut hash = Sha256::new();
        hash.update(source);
        hash.update(raw_id.as_bytes());
        Self {
            summary,
            secret,
            crypt: None,
            auth: (!summary.ws_keys.is_empty() && !secret.trim().is_empty())
                .then(|| summary.ws_salt.as_deref().map(hmac_key))
                .flatten(),
            namespace: hex::encode(&hash.finalize()[..16]),
            slots: HashMap::new(),
        }
    }

    fn identity(&mut self, slot: Option<&str>) -> (&str, &str) {
        let Some(slot) = slot else { return ("", "") };
        let identity = self.slots.entry(slot.to_owned()).or_insert_with(|| {
            if let (Some(auth), Some(payload)) = (&self.auth, self.summary.ws_keys.get(slot)) {
                self.crypt = self
                    .crypt
                    .take()
                    .or_else(|| ws_crypt::derive_key(self.secret));
                if let Some(crypt) = &self.crypt {
                    if let Some(key) = ws_crypt::decrypt(crypt, payload)
                        .filter(|key| valid_workspace_key(key) && ws_crypt::slot(auth, key) == slot)
                    {
                        let name = self
                            .summary
                            .ws_enc_names
                            .get(slot)
                            .and_then(|payload| ws_crypt::decrypt(crypt, payload))
                            .filter(|name| valid_text(name, MAX_PATH))
                            .unwrap_or_else(|| bare_name(&key).unwrap_or(slot).to_owned());
                        return (key, name);
                    }
                }
            }
            let name = self
                .summary
                .ws_names
                .get(slot)
                .and_then(|name| bare_name(name))
                .unwrap_or(slot);
            (format!("peer:{}:{slot}", self.namespace), name.to_owned())
        });
        (&identity.0, &identity.1)
    }

    fn push_request(
        &mut self,
        rows: &mut Vec<PeerRow>,
        filter: &Filter,
        request: &Request,
        day: NaiveDate,
        tool: Tool,
        instance: Option<&str>,
    ) {
        let day = day.to_string();
        let resolved = resolved_model(&request.m, request.mr.as_deref());
        let summary = self.summary;
        let (key, name) = self.identity(request.w.as_deref());
        if selected(
            filter,
            (&day, request.t),
            &request.l,
            &request.m,
            resolved,
            key,
            request.s.as_deref(),
        ) {
            let ttft_approx = request.ta.unwrap_or_default();
            rows.push(PeerRow {
                record: Record {
                    tool,
                    time: request.t,
                    day,
                    model: request.m.clone(),
                    model_display: model_display(&request.m),
                    model_resolved: resolved.to_owned(),
                    workspace_key: key.to_owned(),
                    workspace_name: name.to_owned(),
                    session: request
                        .s
                        .as_deref()
                        .filter(|id| session_id(id))
                        .map(str::to_owned),
                    native_id: request.i.clone(),
                    tokens: request.amounts.tokens(request.iv),
                    cache_creation_short: request.amounts.cs,
                    cache_creation_long: request.amounts.cl,
                    requests: 1,
                    metadata: RecordMetadata {
                        device: Some(summary.device.clone()),
                        tool_instance: instance.map(str::to_owned),
                        reasoning_effort: request.re.clone(),
                        latency_ms: request.la,
                        first_token_ms: request.ft,
                        ttft_approx,
                        duration_ms: request.du,
                        credits: request.e,
                        ..RecordMetadata::default()
                    },
                    rate_key: None,
                },
                cost_cny: peer_cost(request.amounts.c, request.e),
                from_detail: true,
                unknown_cost: false,
                unpriced_requests: i64::from(request.amounts.up.unwrap_or(0) > 0),
                ttft: dm_core::ttft_contribution(request.ft, 1, 0, ttft_approx),
                speed: dm_core::speed_contribution(
                    request.amounts.o,
                    request.du,
                    request.la,
                    request.ft,
                ),
            });
        }
    }

    #[expect(clippy::too_many_arguments, reason = "internal workspace cell helper")]
    fn push_workspace_cell(
        &mut self,
        rows: &mut Vec<PeerRow>,
        filter: &Filter,
        (day, time): (&str, i64),
        tool: Tool,
        instance: Option<&str>,
        slot: &str,
        cell: &Cell,
    ) {
        let (key, _) = self.identity(Some(slot));
        let tool_key = dm_core::format_tool_key(tool, instance);
        if selected(
            filter,
            (day, time),
            &tool_key,
            "unknown",
            "unknown",
            key,
            None,
        ) {
            rows.push(self.cell_row(day, time, tool, instance, "unknown", Some(slot), cell));
        }
    }

    #[expect(clippy::too_many_arguments, reason = "internal peer cell row builder")]
    fn cell_row(
        &mut self,
        day: &str,
        time: i64,
        tool: Tool,
        instance: Option<&str>,
        model: &str,
        slot: Option<&str>,
        cell: &Cell,
    ) -> PeerRow {
        let summary = self.summary;
        let (key, name) = self.identity(slot);
        let cost_cny = peer_cost(cell.amounts.c, cell.credits);
        let unknown_cost = model == "unknown" && cost_cny.is_none();
        PeerRow {
            record: Record {
                tool,
                time,
                day: day.to_owned(),
                model: model.to_owned(),
                model_display: model_display(model),
                model_resolved: resolved_model(model, cell.mr.as_deref()).to_owned(),
                workspace_key: key.to_owned(),
                workspace_name: name.to_owned(),
                session: None,
                native_id: None,
                tokens: cell.amounts.tokens(cell.i),
                cache_creation_short: cell.amounts.cs,
                cache_creation_long: cell.amounts.cl,
                requests: cell.req.unwrap_or(1),
                metadata: RecordMetadata {
                    device: Some(summary.device.clone()),
                    tool_instance: instance.map(str::to_owned),
                    latency_ms: cell.lat,
                    first_token_ms: cell.ft,
                    duration_ms: cell.dur,
                    credits: cell.credits,
                    ..RecordMetadata::default()
                },
                rate_key: None,
            },
            cost_cny,
            from_detail: false,
            unknown_cost,
            unpriced_requests: cell.amounts.up.unwrap_or(0),
            speed: cell.so.zip(cell.sd).filter(|&(o, d)| o > 0 && d > 0),
            // Older peers sent only the sum. Total requests cannot substitute for sample count.
            ttft: cell
                .ft
                .zip(cell.fc)
                .filter(|&(ft, fc)| ft > 0 && fc > 0)
                .map(|(ft, fc)| (ft, fc, cell.fa.unwrap_or(0).clamp(0, fc))),
        }
    }
}

fn peer_cost(cost: Option<f64>, credits: f64) -> Option<f64> {
    cost.or_else(|| (credits > 0.0).then_some(0.0))
}

fn selected(
    filter: &Filter,
    (day, time): (&str, i64),
    tool_key: &str,
    model: &str,
    resolved: &str,
    workspace: &str,
    session: Option<&str>,
) -> bool {
    fn includes(values: &[String], key: &str) -> bool {
        values.is_empty() || values.iter().any(|value| value == key)
    }
    fn includes_model(values: &[String], key: &str) -> bool {
        values.is_empty()
            || values
                .iter()
                .any(|value| dm_core::models_share_identity(value, key))
    }
    includes(&filter.tool, tool_key)
        && !filter
            .excluded_device_tools
            .iter()
            .any(|(_, hidden)| hidden == tool_key)
        && includes(&filter.workspace, workspace)
        && (includes_model(&filter.model, model) || includes_model(&filter.model, resolved))
        && includes_model(&filter.resolved, resolved)
        && filter
            .session
            .as_deref()
            .is_none_or(|sid| session == Some(sid))
        && filter.start.as_deref().is_none_or(|start| day >= start)
        && filter.end.as_deref().is_none_or(|end| day <= end)
        && filter.from.is_none_or(|from| time >= from)
        && filter.to.is_none_or(|to| time < to)
}

fn resolved_model<'a>(model: &'a str, resolved: Option<&'a str>) -> &'a str {
    resolved
        .or_else(|| model_pricing_key(model))
        .unwrap_or(model)
}

fn timing(metadata: &RecordMetadata) -> (Option<i64>, Option<i64>, Option<i64>) {
    let lat = metadata.latency_ms.filter(|&value| valid_count(value));
    let first = metadata.first_token_ms.filter(|&value| valid_count(value));
    let duration = metadata
        .duration_ms
        .filter(|&value| valid_count(value))
        .or_else(|| lat.zip(first).map(|(lat, first)| (lat - first).max(0)));
    (lat, first, duration)
}

fn request_id(record: &Record) -> String {
    let mut hash = Sha256::new();
    for value in [record.tool.id(), &record.model, &record.model_resolved] {
        hash.update((value.len() as u64).to_le_bytes());
        hash.update(value.as_bytes());
    }
    for value in [
        record.time,
        record.tokens.input_other,
        record.tokens.output,
        record.tokens.input_cache_read,
        record.tokens.input_cache_creation,
    ] {
        hash.update(value.to_le_bytes());
    }
    hash.update(record.metadata.credits.to_le_bytes());
    format!("h:{}", hex::encode(&hash.finalize()[..20]))
}

fn add_count(sum: &mut Option<i64>, value: Option<i64>) {
    if let Some(value) = value {
        *sum = Some(sum.unwrap_or(0).saturating_add(value));
    }
}

fn instant(ms: i64) -> Option<DateTime<Utc>> {
    (0..=MAX_TIME)
        .contains(&ms)
        .then(|| DateTime::from_timestamp_millis(ms))
        .flatten()
}

fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_day(day: &str) -> Option<NaiveDate> {
    let bytes = day.as_bytes();
    (bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 4 | 7) || b.is_ascii_digit()))
    .then(|| NaiveDate::parse_from_str(day, "%Y-%m-%d").ok())
    .flatten()
}

fn day_noon(day: NaiveDate) -> Option<i64> {
    let noon = day.and_hms_opt(12, 0, 0)?;
    Some(
        Local
            .from_local_datetime(&noon)
            .earliest()?
            .timestamp_millis(),
    )
}

fn hmac_key(salt: &str) -> hmac::Key {
    hmac::Key::new(hmac::HMAC_SHA256, salt.as_bytes())
}

fn valid_count(value: i64) -> bool {
    (0..=MAX_COUNT).contains(&value)
}

fn valid_value(value: f64) -> bool {
    (0.0..=MAX_VALUE).contains(&value)
}

#[allow(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde skip predicate receives a reference"
)]
fn is_zero(value: &f64) -> bool {
    *value == 0.0
}

fn valid_text(value: &str, max: usize) -> bool {
    value.len() <= max && !value.trim().is_empty() && !value.chars().any(char::is_control)
}

fn optional_text(value: Option<&str>, max: usize) -> bool {
    value.is_none_or(|value| valid_text(value, max))
}

fn valid_slot(slot: &str) -> bool {
    !slot.is_empty()
        && slot.len() <= 32
        && !slot.starts_with("__")
        && slot
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn valid_workspace_key(key: &str) -> bool {
    valid_text(key, MAX_PATH) && !key.starts_with("peer:") && !key.starts_with("__")
}

fn bare_name(value: &str) -> Option<&str> {
    let name = value
        .trim()
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\', ':'])
        .next()?;
    (valid_text(name, 255) && !matches!(name, "." | "..")).then_some(name)
}

fn session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuotaBin {
    start: String,
    tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_provider: Option<String>,
    model: String,
    model_resolved: Option<String>,
    #[serde(default)]
    i: i64,
    #[serde(flatten)]
    amounts: Amounts,
    req: Option<i64>,
}

impl QuotaBin {
    fn valid(&self) -> bool {
        self.start.len() <= 40
            && DateTime::parse_from_rfc3339(&self.start).is_ok()
            && valid_text(&self.tool, 64)
            && valid_text(&self.model, MAX_MODEL)
            && optional_text(self.model_resolved.as_deref(), MAX_MODEL)
            && self.amounts.valid(self.i)
            && self.req.is_none_or(valid_count)
    }
}

fn quota_usage<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> std::result::Result<Vec<QuotaBin>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Wire {
        Rows(Vec<QuotaBin>),
        Empty(EmptyQuotaUsage),
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct EmptyQuotaUsage {}
    Ok(match Option::<Wire>::deserialize(de)? {
        Some(Wire::Rows(rows)) => rows,
        Some(Wire::Empty(_)) | None => Vec::new(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuotaWindow {
    kind: String,
    label: String,
    used_percent: f64,
    resets_at: Option<String>,
    /// Optional so a peer on an earlier version can still read the summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    amounts: Option<crate::quota::WindowAmounts>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuotaSnapshot {
    #[serde(default, skip_serializing)]
    source: Option<String>,
    /// Preserves the peer's collection source (`wham`, `omp-history`, `zcode-log`, etc.)
    /// separately from the transport (`sync-peer`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    observed_source: Option<String>,
    available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    freshness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account_state: Option<String>,
    fetched_at: Option<String>,
    account_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    credits_balance: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reset_credits: Option<crate::quota::ResetCredits>,
    windows: Vec<QuotaWindow>,
    /// Optional so a peer on an earlier version can still read the summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    balances: Option<Vec<crate::quota::QuotaBalance>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuotaEntry {
    tool: String,
    account_key: Option<String>,
    label: Option<String>,
    snapshot: QuotaSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuotaSample {
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<u8>,
    provider: Option<String>,
    quota_provider: Option<String>,
    account_key: Option<String>,
    window: String,
    sampled_at: String,
    resets_at: Option<String>,
    used_percent: f64,
    source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    capture_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity_kind: Option<String>,
}

impl QuotaSnapshot {
    fn from_provider(cli_q: crate::quota::ProviderQuota) -> Self {
        let observed_source = cli_q.source.clone();
        Self {
            source: cli_q.source,
            observed_source,
            available: cli_q.available,
            reason: cli_q.reason,
            freshness: cli_q.freshness,
            account_state: cli_q.account_state,
            fetched_at: cli_q.fetched_at,
            account_key: Some(cli_q.account_key),
            plan_type: cli_q.plan_type,
            credits_balance: cli_q.credits_balance,
            reset_credits: cli_q.reset_credits,
            windows: cli_q
                .windows
                .into_iter()
                .map(|w| QuotaWindow {
                    kind: w.kind,
                    label: w.label,
                    used_percent: w.used_percent,
                    resets_at: w.resets_at,
                    amounts: w.amounts,
                })
                .collect(),
            balances: cli_q.balances,
        }
    }

    fn valid(&self) -> bool {
        optional_text(self.observed_source.as_deref(), 64)
            && optional_text(self.reason.as_deref(), 64)
            && optional_text(self.freshness.as_deref(), 32)
            && optional_text(self.account_state.as_deref(), 32)
            && optional_text(self.fetched_at.as_deref(), 40)
            && optional_text(self.account_key.as_deref(), 120)
            && optional_text(self.plan_type.as_deref(), 64)
            && self.credits_balance.is_none_or(valid_value)
            && self
                .reset_credits
                .as_ref()
                .is_none_or(crate::quota::ResetCredits::valid_for_sync)
            && self.windows.len() <= 64
            && self.windows.iter().all(|window| {
                valid_text(&window.kind, 64)
                    && valid_text(&window.label, 120)
                    && optional_text(window.resets_at.as_deref(), 40)
                    && valid_value(window.used_percent)
                    && window.amounts.as_ref().is_none_or(valid_amounts)
            })
            && self
                .balances
                .as_ref()
                .is_none_or(|list| list.len() <= 8 && list.iter().all(valid_balance))
    }
}

impl QuotaEntry {
    fn valid(&self) -> bool {
        valid_text(&self.tool, 64)
            && optional_text(self.account_key.as_deref(), 120)
            && optional_text(self.label.as_deref(), 120)
            && self.snapshot.valid()
    }
}

impl QuotaSample {
    fn valid(&self) -> bool {
        optional_text(self.provider.as_deref(), 64)
            && optional_text(self.quota_provider.as_deref(), 64)
            && optional_text(self.account_key.as_deref(), 120)
            && optional_text(self.source.as_deref(), 64)
            && optional_text(self.capture_source.as_deref(), 64)
            && optional_text(self.identity_kind.as_deref(), 64)
            && optional_text(self.resets_at.as_deref(), 40)
            && valid_text(&self.window, 64)
            && valid_text(&self.sampled_at, 40)
            && valid_value(self.used_percent)
    }
}

impl Summary {
    fn add_quotas(&mut self, data_dir: &Path, now: DateTime<Utc>) {
        for provider_quota in crate::quota::providers_for_sync(data_dir) {
            if self.quotas.len() >= 256 {
                break;
            }
            let Some(def) = registry::provider_def(&provider_quota.provider) else {
                continue;
            };
            let provider = def.id;
            let tool = def.tool;
            let tool_id = tool.map_or(def.id, Tool::id);
            let tool_label = tool.map_or(def.label, Tool::label);
            let mut quota = QuotaSnapshot::from_provider(provider_quota);
            if !quota.available
                || (tool == Some(Tool::Antigravity)
                    && !crate::quota::antigravity::trusted_cache(quota.source.as_deref()))
            {
                continue;
            }
            let Some(account) = quota
                .account_key
                .as_deref()
                .and_then(|key| safe_account(provider, key))
            else {
                continue;
            };
            quota.account_key = Some(account);
            quota.fetched_at = safe_time(quota.fetched_at.as_deref());
            quota.plan_type = safe_plan_type(quota.plan_type.as_deref());
            quota.credits_balance = quota.credits_balance.filter(|v| valid_value(*v));
            quota.reset_credits = quota
                .reset_credits
                .filter(crate::quota::ResetCredits::valid_for_sync);
            quota.windows.retain_mut(|window| {
                let Some(label) = shared_window_label(&window.kind, &window.label) else {
                    return false;
                };
                window.label = label;
                window.resets_at = safe_time(window.resets_at.as_deref());
                window.amounts = window.amounts.take().filter(valid_amounts);
                (0.0..=100.0).contains(&window.used_percent)
            });
            quota.windows.truncate(12);
            // A balance is not a window: a card may carry one instead of the other.
            quota.balances = quota.balances.take().and_then(|mut list| {
                list.retain(valid_balance);
                (!list.is_empty()).then_some(list)
            });
            if quota.windows.is_empty() && quota.balances.is_none() {
                continue;
            }
            if let Some(existing) = self
                .quotas
                .iter_mut()
                .find(|q| q.tool == tool_id && q.account_key == quota.account_key)
            {
                if quota.fetched_at > existing.snapshot.fetched_at {
                    std::mem::swap(&mut existing.snapshot, &mut quota);
                }
                if existing.snapshot.plan_type.is_none() {
                    existing.snapshot.plan_type = quota.plan_type;
                }
                continue;
            }
            if tool == Some(Tool::Codex) {
                self.codex_quota = Some(quota.clone());
            }
            self.quotas.push(QuotaEntry {
                tool: tool_id.to_owned(),
                account_key: quota.account_key.clone(),
                label: Some(tool_label.to_owned()),
                snapshot: quota,
            });
        }
        self.add_quota_samples(data_dir, now);
    }

    fn add_quota_samples(&mut self, data_dir: &Path, now: DateTime<Utc>) {
        let cutoff = now.timestamp_millis() - 35 * 86_400_000;
        let mut previous = HashMap::new();
        for local in crate::quota::samples_for_sync(data_dir, cutoff) {
            if registry::provider_def(&local.provider).is_none() {
                continue;
            }
            let Some(account) = safe_account(&local.provider, &local.account_key) else {
                continue;
            };
            let Ok(sampled_at) = DateTime::parse_from_rfc3339(&local.sampled_at) else {
                continue;
            };
            if local.source != "auto"
                || !shareable_window_kind(&local.window)
                || !(0.0..=100.0).contains(&local.used_percent)
            {
                continue;
            }
            let sample = QuotaSample {
                version: Some(2),
                provider: Some(local.provider.clone()),
                quota_provider: Some(local.provider.clone()),
                account_key: Some(account.clone()),
                window: local.window,
                sampled_at: iso(sampled_at.to_utc()),
                resets_at: safe_time(local.resets_at.as_deref()),
                used_percent: local.used_percent,
                source: Some(local.source),
                capture_source: local.capture_source,
                identity_kind: local.identity_kind,
            };
            let key = (local.provider, account, sample.window.clone());
            let value = (sample.used_percent, sample.resets_at.clone());
            if previous
                .insert(key, value.clone())
                .is_some_and(|prev| prev == value)
            {
                continue;
            }
            self.quota_samples.push(sample);
            if self.quota_samples.len() == MAX_QUOTA_POINTS {
                break;
            }
        }
    }

    pub(crate) fn peer_provider_quotas(&self) -> Vec<crate::quota::ProviderQuota> {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for entry in &self.quotas {
            if !entry.snapshot.available
                || (entry.snapshot.windows.is_empty() && entry.snapshot.balances.is_none())
            {
                continue;
            }
            // Peer summaries carry a tool id. It is the tool a registered provider pays
            // for, or the provider id itself for providers without a tool.
            let def = registry::provider_def(&entry.tool)
                .or_else(|| registry::provider_for_tool(&entry.tool));
            let Some(def) = def else {
                continue;
            };
            let (provider, default_label) = (def.id, def.label);
            let account_key = entry
                .account_key
                .clone()
                .or_else(|| entry.snapshot.account_key.clone())
                .unwrap_or_else(|| format!("{provider}:default"));
            if !seen.insert((provider.to_owned(), account_key.clone())) {
                continue;
            }
            let windows = entry
                .snapshot
                .windows
                .iter()
                .map(|w| crate::quota::QuotaWindow {
                    kind: w.kind.clone(),
                    label: w.label.clone(),
                    used_percent: w.used_percent,
                    resets_at: w.resets_at.clone(),
                    amounts: w.amounts.clone(),
                })
                .collect();
            out.push(peer_quota_from_snapshot(
                provider,
                &entry.tool,
                entry
                    .label
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(default_label),
                account_key,
                &self.device,
                &entry.snapshot,
                windows,
                entry.snapshot.balances.clone(),
            ));
        }
        if let Some(codex) = self.codex_quota.as_ref() {
            let account_key = codex
                .account_key
                .clone()
                .unwrap_or_else(|| "openai:default".to_owned());
            if codex.available
                && !codex.windows.is_empty()
                && seen.insert(("openai".to_owned(), account_key.clone()))
            {
                let windows = codex
                    .windows
                    .iter()
                    .map(|w| crate::quota::QuotaWindow {
                        kind: w.kind.clone(),
                        label: w.label.clone(),
                        used_percent: w.used_percent,
                        resets_at: w.resets_at.clone(),
                        amounts: w.amounts.clone(),
                    })
                    .collect();
                out.push(peer_quota_from_snapshot(
                    "openai",
                    "codex",
                    "Codex (OpenAI)",
                    account_key,
                    &self.device,
                    codex,
                    windows,
                    None,
                ));
            }
        }
        out
    }

    pub(crate) fn peer_quota_samples(&self) -> Vec<crate::quota::estimator::QuotaSample> {
        self.quota_samples
            .iter()
            .filter_map(|s| {
                let provider = s.quota_provider.as_deref().or(s.provider.as_deref())?;
                registry::provider_def(provider)?;
                Some(crate::quota::estimator::QuotaSample {
                    provider: provider.to_owned(),
                    window: s.window.clone(),
                    sampled_at: s.sampled_at.clone(),
                    used_percent: s.used_percent,
                    resets_at: s.resets_at.clone(),
                    account_key: s
                        .account_key
                        .clone()
                        .unwrap_or_else(|| format!("{provider}:default")),
                    source: s.source.clone().unwrap_or_else(|| "sync-peer".to_owned()),
                    device: Some(self.device.clone()),
                    capture_source: s.capture_source.clone(),
                    identity_kind: s.identity_kind.clone(),
                })
            })
            .collect()
    }

    #[allow(clippy::cast_precision_loss)]
    pub(crate) fn peer_quota_usage_entries(
        &self,
        from: i64,
        to: i64,
    ) -> Vec<crate::quota::estimator::UsageEntry> {
        self.quota_usage
            .iter()
            .filter_map(|bin| {
                let time = DateTime::parse_from_rfc3339(&bin.start)
                    .ok()?
                    .timestamp_millis();
                if time < from || time >= to {
                    return None;
                }
                let (tool, _) = dm_core::parse_tool_key(&bin.tool)?;
                Some(crate::quota::estimator::UsageEntry {
                    device: Some(self.device.clone()),
                    time,
                    tool,
                    tool_key: bin.tool.clone(),
                    model_provider: bin.model_provider.clone(),
                    model_resolved: bin
                        .model_resolved
                        .clone()
                        .unwrap_or_else(|| bin.model.clone()),
                    input_other: bin.i as f64,
                    input_cache_read: bin.amounts.cr as f64,
                    input_cache_creation: bin.amounts.cc as f64,
                    output: bin.amounts.o as f64,
                    cost_cny: bin.amounts.c.unwrap_or(0.0),
                })
            })
            .collect()
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Builds a peer ProviderQuota projection without losing transport/observed provenance"
)]
fn peer_quota_from_snapshot(
    provider: &str,
    tool: &str,
    label: &str,
    account_key: String,
    device: &str,
    snapshot: &QuotaSnapshot,
    windows: Vec<crate::quota::QuotaWindow>,
    balances: Option<Vec<crate::quota::QuotaBalance>>,
) -> crate::quota::ProviderQuota {
    let reason = snapshot.reason.clone();
    let observed_source = snapshot
        .observed_source
        .clone()
        .or_else(|| snapshot.source.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "sync-peer".to_owned());
    crate::quota::ProviderQuota {
        provider: provider.to_owned(),
        tool: tool.to_owned(),
        label: label.to_owned(),
        available: true,
        reason: reason.clone(),
        source: Some(observed_source),
        plan_type: safe_plan_type(snapshot.plan_type.as_deref()),
        credits_balance: snapshot.credits_balance,
        reset_credits: snapshot.reset_credits.clone(),
        account_key,
        fetched_at: snapshot.fetched_at.clone(),
        windows,
        device: device.to_owned(),
        device_label: device.to_owned(),
        balances,
        account_state: snapshot.account_state.clone(),
        transport_source: Some("sync-peer".to_owned()),
        freshness: snapshot.freshness.clone(),
        last_error: reason.filter(|r| r != "stale"),
    }
}

fn safe_time(value: Option<&str>) -> Option<String> {
    let time = DateTime::parse_from_rfc3339(value?).ok()?;
    Some(iso(time.to_utc()))
}

fn safe_account(provider: &str, key: &str) -> Option<String> {
    let identity = crate::quota::identity::AccountIdentity::decode(provider, key).ok()?;
    match identity {
        crate::quota::identity::AccountIdentity::Verified { .. }
        | crate::quota::identity::AccountIdentity::Credential { .. } => Some(identity.to_wire()),
        crate::quota::identity::AccountIdentity::Named { ref slug, .. } => {
            // Reject reserved unhashed CLI/default prefixes that must never sync as named accounts.
            if slug.as_str().starts_with("cli:") || slug.as_str().starts_with("default:") {
                None
            } else {
                Some(identity.to_wire())
            }
        }
        crate::quota::identity::AccountIdentity::DeviceLocal { ref namespace, .. } => {
            let ns = namespace.as_str();
            (ns == "default"
                || (provider == "antigravity"
                    && ns.strip_prefix("cli:").is_some_and(|hex| {
                        hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit())
                    })))
            .then(|| identity.to_wire())
        }
    }
}

fn safe_plan_type(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    trimmed
        .chars()
        .all(|c| c.is_alphanumeric() || " ·-+()._".contains(c))
        .then(|| trimmed.to_owned())
}

/// The label each fixed window kind is shared under.
const WINDOW_LABELS: &[(&str, &str)] = &[
    ("session", "5-hour"),
    ("weekly", "Weekly"),
    ("monthly", "Monthly"),
    ("bucket:3p-5h", "Claude · 5 小时"),
    ("bucket:3p_5h", "Claude · 5 小时"),
    ("bucket:3p-weekly", "Claude · 每周"),
    ("bucket:3p_weekly", "Claude · 每周"),
];

/// Whether a window kind is shared. A one-time balance is known by its kind
/// alone; what follows the colon only tells concurrent ones apart.
fn shareable_window_kind(kind: &str) -> bool {
    if WINDOW_LABELS.iter().any(|(known, _)| *known == kind) {
        return true;
    }
    kind.strip_prefix("one_time").is_some_and(|rest| {
        rest.is_empty()
            || rest.strip_prefix(':').is_some_and(|tail| {
                !tail.is_empty()
                    && tail.len() <= 40
                    && tail
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
    })
}

/// The label a window is shared under. Fixed kinds always get the same label,
/// so a peer cannot push arbitrary text. The name of a one-time balance is part
/// of the reading, so it is kept in a restricted character set instead.
fn shared_window_label(kind: &str, label: &str) -> Option<String> {
    if !shareable_window_kind(kind) {
        return None;
    }
    if kind == "one_time" || kind.starts_with("one_time:") {
        return Some(
            safe_plan_type(Some(label)).unwrap_or_else(|| crate::quota::ONE_TIME_LABEL.to_owned()),
        );
    }
    WINDOW_LABELS
        .iter()
        .find(|(known, _)| *known == kind)
        .map(|(_, label)| (*label).to_owned())
}

fn valid_amounts(amounts: &crate::quota::WindowAmounts) -> bool {
    let plain_unit = amounts.unit.is_empty()
        || (amounts.unit.len() <= 16
            && amounts
                .unit
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    valid_value(amounts.used)
        && valid_value(amounts.total)
        && amounts.total > 0.0
        && amounts.used <= amounts.total
        && plain_unit
}

fn valid_balance(balance: &crate::quota::QuotaBalance) -> bool {
    let three_letters =
        balance.currency.len() == 3 && balance.currency.bytes().all(|b| b.is_ascii_alphabetic());
    three_letters
        && valid_value(balance.total)
        && balance.granted.is_none_or(valid_value)
        && balance.topped_up.is_none_or(valid_value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_only_accepts_sanitized_cli_identities() {
        let key = "antigravity:cli:9abcd01234567890";
        assert_eq!(safe_account("antigravity", key).as_deref(), Some(key));
        assert_eq!(
            safe_account("antigravity", "antigravity:cli:untrusted"),
            None
        );
        assert_eq!(safe_account("antigravity", "antigravity:cli"), None);
    }

    #[test]
    fn quota_export_includes_secondary_antigravity_memberships() -> Result<()> {
        let data = tempfile::tempdir()?;
        let mut summary = Summary::default();
        for (suffix, hash) in [
            ("", "1111222233334444"),
            ("-cli-5555666677778888", "5555666677778888"),
        ] {
            std::fs::write(
                data.path().join(format!("antigravity-quota{suffix}.json")),
                serde_json::to_vec(&serde_json::json!({
                    "provider": "antigravity", "tool": "antigravity", "label": "Antigravity",
                    "source": "cli-hub-rpc", "available": true, "reason": null,
                    "accountKey": format!("antigravity:{hash}"),
                    "planType": " Google AI Pro · Trial ", "creditsBalance": null,
                    "fetchedAt": "2026-12-16T08:00:00Z",
                    "windows": [{"kind": "session", "label": "Gemini", "usedPercent": 10.0}]
                }))?,
            )?;
        }
        summary.add_quotas(data.path(), Utc::now());
        summary.validate_quota()?;
        let cards = summary.peer_provider_quotas();
        assert_eq!(cards.len(), 2);
        assert!(
            cards
                .iter()
                .all(|q| q.plan_type.as_deref() == Some("Google AI Pro · Trial"))
        );
        Ok(())
    }

    #[test]
    fn codex_reset_quota_round_trips_through_disk_and_both_summary_formats() -> Result<()> {
        let data = tempfile::tempdir()?;
        let reset = json!({
            "availableCount": 2, "observedAt": "2026-12-15T10:00:00Z",
            "detailState": "available", "expiringWithin7d": 1,
            "nextExpiryAt": "2026-12-16T10:00:00Z",
            "expires": [
                {"count": 1, "expiresAt": "2026-12-16T10:00:00Z"},
                {"count": 1, "expiresAt": null}
            ]
        });
        let mut disk = json!({
            "provider": "openai", "tool": "codex", "label": "Codex",
            "available": true, "reason": null, "source": "wham",
            "accountKey": "openai:1111222233334444", "planType": null,
            "fetchedAt": "2026-12-16T08:00:00Z",
            "creditsBalance": 12.5, "resetCredits": reset,
            "windows": [{"kind":"session", "label":"5-hour", "usedPercent":12.0}]
        });
        disk["resetCredits"]["expires"][0]["id"] = json!("mock-credit-id");
        disk["resetCredits"]["email"] = json!("x@example.com");
        std::fs::write(
            data.path().join("codex-quota.json"),
            serde_json::to_vec(&disk)?,
        )?;
        let mut summary = Summary {
            device: "wsl".into(),
            ..Summary::default()
        };
        summary.add_quotas(data.path(), Utc::now());
        let wire = serde_json::to_string(&summary)?;
        assert!(!wire.contains("mock-credit-id") && !wire.contains("@example.com"));
        let mut parsed: Summary = serde_json::from_str(&wire)?;
        parsed.validate_quota()?;
        assert_eq!(parsed.quotas.len(), 1);
        for _ in 0..2 {
            let cards = parsed.peer_provider_quotas();
            assert_eq!(cards.len(), 1);
            assert_eq!(cards[0].credits_balance, Some(12.5));
            assert_eq!(serde_json::to_value(&cards[0].reset_credits)?, reset);
            let snapshot = QuotaSnapshot::from_provider(cards[0].clone());
            assert_eq!(snapshot.reset_credits, cards[0].reset_credits);
            assert_eq!(snapshot.credits_balance, cards[0].credits_balance);
            parsed.quotas.clear();
        }
        Ok(())
    }

    #[test]
    fn sync_quota_accepts_legacy_and_rejects_invalid_reset_credits() -> Result<()> {
        let mut snapshot = json!({"available": true, "windows":[]});
        assert!(serde_json::from_value::<QuotaSnapshot>(snapshot.clone())?.valid());
        let reset = json!({"availableCount":1, "observedAt":"2026-12-15T10:00:00Z", "detailState":"available"});
        for (key, value) in [
            ("availableCount", json!(10_001)),
            ("observedAt", json!("x".repeat(41))),
            ("nextExpiryAt", json!("x@example.com")),
            ("expiringWithin7d", json!(2)),
            ("expires", json!([{"count":1, "expiresAt":"x".repeat(41)}])),
            ("expires", json!([{"count":1, "expiresAt":"invalid"}])),
            ("expires", json!([{"count":2}])),
            ("expires", json!(vec![json!({"count":1}); 65])),
        ] {
            snapshot["resetCredits"] = reset.clone();
            snapshot["resetCredits"][key] = value;
            let summary: Summary = serde_json::from_value(json!({"codexQuota":snapshot}))?;
            assert!(summary.validate_quota().is_err(), "{key}");
        }
        Ok(())
    }

    #[test]
    fn sync_preserves_plan_type_and_3p_windows() {
        assert_eq!(
            shared_window_label("bucket:3p-5h", "anything"),
            Some("Claude · 5 小时".to_owned())
        );
        assert_eq!(
            shared_window_label("bucket:3p-weekly", ""),
            Some("Claude · 每周".to_owned())
        );
        assert_eq!(safe_plan_type(Some("<script>")), None);

        let mut summary = Summary {
            device: "wsl".into(),
            ..Summary::default()
        };
        summary.quotas.push(QuotaEntry {
            tool: "antigravity".into(),
            account_key: Some("antigravity:2b4f892c984933f1".into()),
            label: Some("Antigravity".into()),
            snapshot: QuotaSnapshot {
                source: Some("agy-cli".into()),
                observed_source: Some("agy-cli".into()),
                available: true,
                reason: None,
                freshness: None,
                account_state: None,
                fetched_at: Some("2026-12-15T10:00:00Z".into()),
                account_key: Some("antigravity:2b4f892c984933f1".into()),
                plan_type: Some("Google AI Ultra 5x".into()),
                credits_balance: None,
                reset_credits: None,
                windows: vec![
                    QuotaWindow {
                        kind: "session".into(),
                        label: "5-hour".into(),
                        used_percent: 20.0,
                        resets_at: None,
                        amounts: None,
                    },
                    QuotaWindow {
                        kind: "bucket:3p-5h".into(),
                        label: "Claude · 5 小时".into(),
                        used_percent: 0.0,
                        resets_at: None,
                        amounts: None,
                    },
                ],
                balances: None,
            },
        });
        let restored = summary.peer_provider_quotas();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].plan_type.as_deref(), Some("Google AI Ultra 5x"));
        assert_eq!(restored[0].windows.len(), 2);
        assert_eq!(restored[0].windows[1].kind, "bucket:3p-5h");
    }

    #[test]
    fn sync_shares_monthly_and_one_time_windows_with_their_amounts() {
        assert_eq!(
            safe_plan_type(Some(" Google AI Ultra 5x ")).as_deref(),
            Some("Google AI Ultra 5x")
        );
        assert_eq!(
            shared_window_label("monthly", " Monthly "),
            Some("Monthly".to_owned())
        );
        assert_eq!(
            shared_window_label("one_time", "GLM-5.4"),
            Some("GLM-5.4".to_owned())
        );
        // Concurrent one-time balances are told apart by a restricted suffix.
        assert_eq!(
            shared_window_label("one_time:glm-5-4", "GLM-5.4"),
            Some("GLM-5.4".to_owned())
        );
        assert!(shareable_window_kind("one_time:glm-5-4"));
        // A name the response left out, and a name that is not plain text.
        assert_eq!(
            shared_window_label("one_time", ""),
            Some("One-time".to_owned())
        );
        assert_eq!(
            shared_window_label("one_time", "<script>"),
            Some("One-time".to_owned())
        );
        for kind in ["", "one_time:", "one_time:GLM", "one_time:a:b", "tokens"] {
            assert!(!shareable_window_kind(kind), "{kind}");
        }
        assert_eq!(shared_window_label("tokens", "x"), None);

        let amounts = crate::quota::WindowAmounts {
            used: 1.0,
            total: 10.0,
            unit: "token".to_owned(),
        };
        let valid = |amounts| QuotaSnapshot {
            source: None,
            observed_source: None,
            available: true,
            reason: None,
            freshness: None,
            account_state: None,
            fetched_at: Some("2026-12-19T10:00:00Z".into()),
            account_key: Some("zhipu:default".into()),
            plan_type: Some("ZCODE WEEKEND BUILD".into()),
            credits_balance: None,
            reset_credits: None,
            windows: vec![QuotaWindow {
                kind: "one_time".into(),
                label: "GLM-5.4".into(),
                used_percent: 10.0,
                resets_at: None,
                amounts,
            }],
            balances: None,
        };
        assert!(valid(Some(amounts.clone())).valid());
        assert!(
            !valid(Some(crate::quota::WindowAmounts {
                used: 11.0,
                total: 10.0,
                unit: String::new()
            }))
            .valid()
        );
        assert!(
            !valid(Some(crate::quota::WindowAmounts {
                used: 1.0,
                total: 10.0,
                unit: "<script>".into()
            }))
            .valid()
        );
    }

    #[test]
    fn sync_shares_a_card_that_carries_a_balance_instead_of_windows() {
        let balance = crate::quota::QuotaBalance {
            currency: "CNY".into(),
            total: 4.08,
            granted: Some(0.0),
            topped_up: Some(4.08),
            limit: None,
            label: None,
            caption: None,
            details: None,
        };
        let snapshot = |balances| QuotaSnapshot {
            source: None,
            observed_source: None,
            available: true,
            reason: None,
            freshness: None,
            account_state: None,
            fetched_at: Some("2026-12-19T10:00:00Z".into()),
            account_key: Some("deepseek:default:1111222233334444".into()),
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            windows: Vec::new(),
            balances,
        };
        assert!(snapshot(Some(vec![balance.clone()])).valid());
        assert!(
            !snapshot(Some(vec![crate::quota::QuotaBalance {
                currency: "<script>".into(),
                ..balance.clone()
            }]))
            .valid()
        );

        let mut summary = Summary {
            device: "wsl".into(),
            ..Summary::default()
        };
        summary.quotas.push(QuotaEntry {
            tool: "dsh".into(),
            account_key: Some("deepseek:default:1111222233334444".into()),
            label: None,
            snapshot: snapshot(Some(vec![balance])),
        });
        let restored = summary.peer_provider_quotas();
        let [card] = restored.as_slice() else {
            panic!("one card is restored");
        };
        assert_eq!(card.provider, "deepseek");
        assert_eq!(card.tool, "dsh");
        assert_eq!(card.label, "DeepSeek");
        assert_eq!(card.balances.as_ref().map(Vec::len), Some(1));
        assert_eq!(card.source.as_deref(), Some("sync-peer"));
        assert_eq!(card.transport_source.as_deref(), Some("sync-peer"));
        assert!(card.windows.is_empty());

        // With neither a window nor a balance there is nothing to show.
        summary.quotas[0].snapshot.balances = None;
        assert!(summary.peer_provider_quotas().is_empty());
    }

    #[test]
    fn sync_preserves_named_accounts_and_observed_source_fields() {
        assert_eq!(
            safe_account("kimi", "kimi:work").as_deref(),
            Some("kimi:work")
        );
        assert_eq!(safe_account("kimi", "kimi:../bad"), None);
        assert_eq!(
            safe_account("antigravity", "antigravity:cli:1111222233334444").as_deref(),
            Some("antigravity:cli:1111222233334444")
        );
        assert_eq!(safe_account("openai", "openai:default@wsl"), None);

        let mut summary = Summary {
            device: "peer-a".into(),
            ..Summary::default()
        };
        summary.quotas.push(QuotaEntry {
            tool: "kimi-code".into(),
            account_key: Some("kimi:work".into()),
            label: Some("Kimi · Work".into()),
            snapshot: QuotaSnapshot {
                source: None,
                observed_source: Some("omp-history".into()),
                available: true,
                reason: Some("stale".into()),
                freshness: Some("recorded".into()),
                account_state: None,
                fetched_at: Some("2026-12-20T10:00:00Z".into()),
                account_key: Some("kimi:work".into()),
                plan_type: None,
                credits_balance: None,
                reset_credits: None,
                windows: vec![QuotaWindow {
                    kind: "weekly".into(),
                    label: "Weekly".into(),
                    used_percent: 30.0,
                    resets_at: None,
                    amounts: None,
                }],
                balances: None,
            },
        });
        let cards = summary.peer_provider_quotas();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].account_key, "kimi:work");
        assert_eq!(cards[0].source.as_deref(), Some("omp-history"));
        assert_eq!(cards[0].transport_source.as_deref(), Some("sync-peer"));
        assert_eq!(cards[0].reason.as_deref(), Some("stale"));
        assert_eq!(cards[0].freshness.as_deref(), Some("recorded"));
        assert_eq!(cards[0].last_error, None);
    }

    #[test]
    fn content_hash_tracks_slots_but_ignores_nonce_changes() {
        let mut summary = Summary::default();
        summary.ws_keys.insert("slot".into(), "a".into());
        summary.ws_enc_names.insert("slot".into(), "b".into());
        let before = summary.content_hash();
        summary.ws_keys.insert("slot".into(), "c".into());
        summary.ws_enc_names.insert("slot".into(), "d".into());
        assert_eq!(before, summary.content_hash());
        summary.ws_enc_names.clear();
        assert_ne!(before, summary.content_hash());
    }
    use serde_json::json;

    #[test]
    fn daily_totals_only_replace_cells_with_complete_detail() -> Result<()> {
        let day = "2026-12-08";
        let timestamp = DateTime::parse_from_rfc3339("2026-12-08T12:00:00Z")?.timestamp_millis();
        let wire = json!({
            "version": 7,
            "device": "remote workstation",
            "generatedAt": timestamp,
            "days": {
                (day): {
                    "codex": {
                        "complete": {"i": 2, "req": 1},
                        "partial": {"i": 9, "req": 2, "c": 1.75}
                    }
                }
            },
            "requestsDays": [day],
            "quotaSamples": [],
            "requests": [
                {"i": "h:a", "t": timestamp, "l": "codex", "m": "complete", "iv": 2, "d": day},
                {"i": "h:b", "t": timestamp + 1, "l": "codex", "m": "partial", "iv": 3, "d": day}
            ]
        });
        let summary = decode(&serde_json::to_vec(&wire)?)?;
        assert_eq!(
            summary.generated_at().as_deref(),
            Some("2026-12-08T12:00:00.000Z")
        );
        let rows = summary.rows(&Filter::default(), "");
        let usage = rows
            .iter()
            .map(|r| r.record.tokens.input_other)
            .sum::<i64>();
        assert_eq!(usage, 11);
        assert_eq!(rows.iter().map(|r| r.record.requests).sum::<i64>(), 3);
        let partial = rows
            .iter()
            .find(|r| r.record.model == "partial")
            .context("missing partial aggregate")?;
        assert_eq!(
            partial.record.metadata.device.as_deref(),
            Some("remote workstation")
        );
        assert_eq!(partial.cost_cny, Some(1.75));
        assert!(partial.record.native_id.is_none());
        let time = Filter {
            from: Some(timestamp + 1),
            to: Some(timestamp + 2),
            ..Filter::default()
        };
        let details = summary.timed_rows(&time, "");
        assert_eq!(
            details
                .iter()
                .map(|r| r.record.tokens.input_other)
                .sum::<i64>(),
            3
        );
        assert_eq!(details[0].record.time, timestamp + 1);
        Ok(())
    }

    #[test]
    fn legacy_workspace_cells_do_not_claim_model_or_time_precision() -> Result<()> {
        let summary = decode(
            br#"{
            "version": 4, "device": "linux",
            "days": {"2026-12-08": {"codex": {"gpt-5": {"i": 60, "req": 4}}}},
            "wsDaily": {"2026-12-08": {"codex": {"0123456789abcdef": {"i": 25, "req": 2}}}},
            "wsNames": {"0123456789abcdef": "/private/local/project"},
            "quotaUsage": {}
        }"#,
        )?;
        let filter = Filter::default();
        let workspace = summary.workspace_rows(&filter, "");
        assert_eq!(workspace[0].record.workspace_name, "project");
        let selected = Filter {
            workspace: vec![workspace[0].record.workspace_key.clone()],
            ..filter.clone()
        };
        assert_eq!(summary.rows(&selected, "")[0].record.tokens.input_other, 25);
        let model = Filter {
            model: vec!["gpt-5".to_owned()],
            ..selected
        };
        assert!(summary.workspace_rows(&model, "").is_empty());
        assert!(summary.timed_rows(&filter, "").is_empty());
        assert_eq!(summary.rows(&filter, "")[0].record.tokens.input_other, 60);
        Ok(())
    }

    #[test]
    fn only_authenticated_workspace_keys_merge_across_peers() -> Result<()> {
        let secret = "test workspace wire validation";
        let key = ws_crypt::derive_key(secret).context("missing encryption key")?;
        let salt = "cccccccccccccccccccccccccccccccc";
        let path = "/remote/project";
        let slot = ws_crypt::slot(&hmac_key(salt), path);
        let make_summary = |device, encrypted| {
            decode(&serde_json::to_vec(&json!({
                "version": 7, "device": device, "wsSalt": salt,
                "wsDaily": {"2026-12-08": {"codex": {(&slot): {"i": 25, "req": 2}}}},
                "wsKeys": {(&slot): encrypted}
            }))?)
        };
        let encrypted = ws_crypt::encrypt(&key, path)?;
        let left = make_summary("left", &encrypted)?;
        let right = make_summary("right", &encrypted)?;
        let filter = Filter::default();
        let left_hash = left.workspace_rows(&filter, "")[0]
            .record
            .workspace_key
            .clone();
        let right_hash = right.workspace_rows(&filter, "")[0]
            .record
            .workspace_key
            .clone();
        assert_ne!(left_hash, right_hash);
        assert_eq!(
            left.workspace_rows(&filter, secret)[0].record.workspace_key,
            path
        );
        assert_eq!(
            right.workspace_rows(&filter, secret)[0]
                .record
                .workspace_key,
            path
        );
        let other = ws_crypt::encrypt(&key, "/different/path")?;
        let invalid = make_summary("left", &other)?;
        assert_eq!(
            invalid.workspace_rows(&filter, secret)[0]
                .record
                .workspace_key,
            left_hash
        );
        Ok(())
    }

    #[test]
    fn synthetic_rows_never_publish_a_partial_request_day() -> Result<()> {
        let day = "2026-12-08";
        let date = parse_day(day).context("expected a valid test date")?;
        let time = DateTime::parse_from_rfc3339("2026-12-08T12:00:00Z")?.timestamp_millis();
        let mut summary = Summary {
            version: VERSION,
            device: "workstation".to_owned(),
            ..Summary::default()
        };
        let mut used_tools = [false; Tool::ALL.len()];
        let mut used_kettu_tools = BTreeSet::new();
        let salt = hmac_key("test");
        let mut publish = PublishRows {
            summary: &mut summary,
            min_detail: date,
            today: date,
            min_quota_time: 0,
            detail: BTreeMap::new(),
            detail_count: 0,
            quota: BTreeMap::new(),
            slots: HashMap::new(),
            used_tools: &mut used_tools,
            used_kettu_tools: &mut used_kettu_tools,
            ws_key: Some(&salt),
            ws_crypt: None,
            share_names: true,
            share_details: true,
            share_quotas: false,
        };
        let record = Record {
            tool: Tool::Codex,
            time,
            day: day.to_owned(),
            model: "gpt-5".to_owned(),
            model_display: "gpt-5".to_owned(),
            model_resolved: "gpt-5".to_owned(),
            workspace_key: "/sensitive/root/project".to_owned(),
            workspace_name: "/sensitive/root/project".to_owned(),
            session: Some("sessions/private-path".to_owned()),
            native_id: Some("private-source-id".to_owned()),
            tokens: Tokens {
                input_other: 10,
                ..Tokens::default()
            },
            cache_creation_short: None,
            cache_creation_long: None,
            requests: 1,
            metadata: RecordMetadata {
                first_token_ms: Some(123),
                ttft_approx: true,
                ..RecordMetadata::default()
            },
            rate_key: None,
        };
        publish.add(&record, 1.0, false)?;
        let detail = publish.detail[day].as_ref().context("request detail")?;
        assert_eq!(detail[0].ta, Some(true));
        publish.add(
            &Record {
                requests: 3,
                ..record
            },
            2.5,
            true,
        )?;
        publish.finish();
        let json = serde_json::to_string(&summary)?;
        assert!(!json.contains("/sensitive/root"));
        assert!(!json.contains("sessions/private-path"));
        assert!(json.contains("project"));
        let decoded = decode(json.as_bytes())?;
        assert!(decoded.timed_rows(&Filter::default(), "").is_empty());
        let rows = decoded.rows(&Filter::default(), "");
        assert_eq!(rows[0].record.requests, 4);
        assert_eq!(rows[0].unpriced_requests, 3);
        assert_eq!(rows[0].ttft, Some((123, 1, 1)));
        assert_eq!(
            decoded.workspace_rows(&Filter::default(), "")[0].ttft,
            rows[0].ttft
        );
        assert_eq!(
            decoded.workspace_rows(&Filter::default(), "")[0].unpriced_requests,
            3
        );
        Ok(())
    }

    #[test]
    fn legacy_v1_to_v7_and_invalid_payload_matrix() -> Result<()> {
        // v1/v3/v5/v7 without deviceId, with unknown tools, flat wsDaily, and corrupted ciphertext.
        for version in [1_u8, 3, 5, 7] {
            let wire = json!({
                "version": version,
                "device": format!("legacy-v{version}"),
                "days": {
                    "2026-12-08": {
                        "codex": { "gpt-5": { "i": 50, "o": 10, "req": 2 } },
                        "unknown-future-tool": { "foo": { "i": 999 } }
                    }
                },
                "wsSalt": "0123456789abcdef0123456789abcdef",
                "wsDaily": {
                    "2026-12-08": {
                        "aaaaaaaaaaaaaaaa": { "tool": "codex", "i": 20, "req": 1 }
                    }
                },
                "wsKeys": {
                    "aaaaaaaaaaaaaaaa": "v1.corrupted_not_valid_base64_or_tag"
                }
            });
            let summary = decode(&serde_json::to_vec(&wire)?)?;
            let rows = summary.rows(&Filter::default(), "any-secret");
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].record.tokens.total(), 60);
            assert!(!rows[0].from_detail);
            let ws_rows = summary.workspace_rows(&Filter::default(), "any-secret");
            assert_eq!(ws_rows.len(), 1);
            // Corrupted ciphertext must fall back to namespaced hash slot and flag unknown cost.
            assert!(ws_rows[0].record.workspace_key.starts_with("peer:"));
            assert!(ws_rows[0].unknown_cost);
        }

        // Invalid versions, dates, or counts must be rejected cleanly.
        for bad in [
            json!({"version": 0, "device": "bad"}),
            json!({"version": 99, "device": "bad"}),
            json!({"version": 7, "device": "bad", "days": {"not-a-date": {"codex": {"m": {"i": 1}}}}}),
            json!({"version": 7, "device": "bad", "days": {"2026-12-08": {"codex": {"m": {"i": -5}}}}}),
        ] {
            assert!(decode(&serde_json::to_vec(&bad)?).is_err());
        }
        Ok(())
    }

    #[test]
    fn session_filter_selects_only_matching_peer_requests_across_rows_and_workspaces() -> Result<()>
    {
        let day = "2026-12-25";
        let ts = DateTime::parse_from_rfc3339("2026-12-25T10:00:00Z")?.timestamp_millis();
        let sid_a = "11111111-2222-3333-4444-555555555555";
        let sid_b = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let wire = json!({
            "version": 7,
            "device": "remote-peer",
            "days": {
                (day): {
                    "codex": {
                        "gpt-5": { "i": 999, "o": 100, "req": 5 }
                    }
                }
            },
            "wsDaily": {
                (day): {
                    "codex": {
                        "slot1": { "i": 999, "o": 100, "req": 5 }
                    }
                }
            },
            "wsNames": { "slot1": "repo" },
            "requestsDays": [day],
            "requests": [
                { "i": "r1", "t": ts, "l": "codex", "m": "gpt-5", "iv": 100, "o": 25, "w": "slot1", "d": day, "s": sid_a },
                { "i": "r2", "t": ts + 1000, "l": "codex", "m": "gpt-5", "iv": 200, "o": 50, "w": "slot1", "d": day, "s": sid_b },
                { "i": "r3", "t": ts + 2000, "l": "codex", "m": "gpt-5", "iv": 300, "o": 75, "w": "slot1", "d": day }
            ]
        });
        let summary = decode(&serde_json::to_vec(&wire)?)?;
        let filter = Filter {
            session: Some(sid_a.to_owned()),
            ..Filter::default()
        };

        let timed = summary.timed_rows(&filter, "");
        assert_eq!(timed.len(), 1);
        assert_eq!(timed[0].record.native_id.as_deref(), Some("r1"));
        assert_eq!(timed[0].record.tokens.total(), 125);

        let rows = summary.rows(&filter, "");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].record.native_id.as_deref(), Some("r1"));
        assert_eq!(rows[0].record.tokens.total(), 125);

        let ws_rows = summary.workspace_rows(&filter, "");
        assert_eq!(ws_rows.len(), 1);
        assert_eq!(ws_rows[0].record.native_id.as_deref(), Some("r1"));
        assert_eq!(ws_rows[0].record.workspace_name, "repo");
        Ok(())
    }

    #[test]
    fn uncovered_daily_window_ignores_session_filters() -> Result<()> {
        let day = "2026-12-25";
        let wire = json!({
            "version": 7,
            "device": "remote-peer",
            "days": {
                (day): {
                    "codex": {
                        "gpt-5": { "i": 999, "o": 100, "req": 5 }
                    }
                }
            }
        });
        let summary = decode(&serde_json::to_vec(&wire)?)?;
        let from = DateTime::parse_from_rfc3339("2026-12-20T00:00:00Z")?.timestamp_millis();
        let to = DateTime::parse_from_rfc3339("2026-12-30T00:00:00Z")?.timestamp_millis();
        let window = Filter {
            from: Some(from),
            to: Some(to),
            ..Filter::default()
        };
        assert!(summary.has_uncovered_daily_in_window(&window));

        let session_window = Filter {
            session: Some("11111111-2222-3333-4444-555555555555".to_owned()),
            ..window
        };
        assert!(!summary.has_uncovered_daily_in_window(&session_window));
        Ok(())
    }
}
