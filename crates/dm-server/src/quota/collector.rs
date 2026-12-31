//! One probe per registered source. A collector turns local credentials into
//! provider snapshots; the sampler runs every collector and merges the results.
//!
//! Collectors return the existing `ProviderQuota` shape, so storage, caching and
//! sync keep working unchanged. A failed probe returns an unavailable snapshot
//! with a reason code instead of an error.
//!
//! Tools that only record what they observed (Oh My Pi, `ZCode`) are read once
//! every collector has reported, because whether a reading is used depends on
//! the account's native card.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use chrono::Utc;
use dm_core::Tool;
use futures_util::{StreamExt, stream};

use super::omp_history::{self, OmpAccountState};
use super::{
    AppSettings, ProviderQuota, QuotaService, aliyun, antigravity, deepseek, registry, store,
    zcode_plan,
};

/// Probes that may be in flight at once. Every probe can open a network request
/// or start a subprocess, so the count stays small.
const MAX_CONCURRENT_PROBES: usize = 4;

/// A probe future that owns everything it reads.
///
/// The object lifetime is fixed here rather than left to a type alias, so code
/// that moves probes between tasks can prove the result is `Send`.
pub(crate) struct BoxedProbe<T>(Pin<Box<dyn Future<Output = T> + Send>>);

impl<T> Future for BoxedProbe<T> {
    type Output = T;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<T> {
        self.0.as_mut().poll(cx)
    }
}

type ProbeFuture = BoxedProbe<Vec<ProviderQuota>>;

impl<T> BoxedProbe<T> {
    fn new(future: impl Future<Output = T> + Send + 'static) -> Self {
        Self(Box::pin(future))
    }
}

/// What a probe may read: the data directory, the tool roots and the settings
/// that were current when the sampler started.
pub(crate) struct CollectContext {
    pub data_dir: PathBuf,
    pub codex_roots: Vec<PathBuf>,
    pub kimi_roots: Vec<PathBuf>,
    pub antigravity_roots: Vec<PathBuf>,
    pub omp_roots: Vec<PathBuf>,
    pub zcode_roots: Vec<PathBuf>,
    pub dsh_roots: Vec<PathBuf>,
    pub app: AppSettings,
    /// Set by an explicit refresh; probes may use it to bypass their own cooldown.
    pub force: bool,
}

pub(crate) trait QuotaCollector: Send + Sync {
    /// Start the probe. It owns what it reads, so the sampler can run it on a
    /// background task. One collector may report for several providers.
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture;
}

struct CodexCollector;

impl QuotaCollector for CodexCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let ctx = Arc::clone(ctx);
        BoxedProbe::new(async move {
            svc.fetch_codex(&ctx.data_dir, &ctx.codex_roots, ctx.app.codex_quota_oauth)
                .await
        })
    }
}

struct KimiCollector;

impl QuotaCollector for KimiCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let ctx = Arc::clone(ctx);
        BoxedProbe::new(async move {
            svc.fetch_kimi(&ctx.data_dir, &ctx.kimi_roots, &ctx.app.kimi_api_key)
                .await
        })
    }
}

struct AntigravityCollector;

impl QuotaCollector for AntigravityCollector {
    fn probe(&self, _svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let ctx = Arc::clone(ctx);
        BoxedProbe::new(async move {
            antigravity::fetch_all(
                &ctx.data_dir,
                ctx.antigravity_roots.clone(),
                ctx.app.enable_agy_cli_quota,
                ctx.force,
            )
            .await
        })
    }
}

/// The `DeepSeek` balance of the API key dsh has stored, if any.
struct DshCollector;

impl QuotaCollector for DshCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let ctx = Arc::clone(ctx);
        BoxedProbe::new(async move {
            let roots = ctx.dsh_roots.clone();
            let keys = tokio::task::spawn_blocking(move || {
                let mut found = Vec::new();
                let mut seen = std::collections::BTreeSet::new();
                for root in &roots {
                    if let Ok(Some(key)) = dm_collect::dsh_quota::deepseek_api_key(root)
                        && seen.insert(key.clone())
                    {
                        found.push(key);
                    }
                }
                found
            })
            .await
            .unwrap_or_default();
            if keys.is_empty() {
                return vec![deepseek::no_credentials()];
            }
            let mut cards = Vec::with_capacity(keys.len());
            for (idx, key) in keys.into_iter().enumerate() {
                let mut card = deepseek::fetch(&svc, &key, ctx.force).await;
                if idx > 0 && card.label == "DeepSeek" {
                    card.label = format!("DeepSeek · 账号 {}", idx + 1);
                }
                cards.push(card);
            }
            cards
        })
    }
}

/// One additional Kimi account that the user registered with its own API key.
struct NamedKimiCollector {
    account_key: String,
    label: String,
    api_key: String,
}

impl QuotaCollector for NamedKimiCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let ctx = Arc::clone(ctx);
        let account_key = self.account_key.clone();
        let label = self.label.clone();
        let api_key = self.api_key.clone();
        BoxedProbe::new(async move {
            vec![
                svc.fetch_named_kimi_account(&ctx.data_dir, &api_key, account_key, label)
                    .await,
            ]
        })
    }
}

/// One configured Alibaba Cloud Bailian RAM account.
struct AliyunCollector {
    label: String,
    access_key_id: String,
    access_key_secret: String,
}

impl QuotaCollector for AliyunCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let label = self.label.clone();
        let access_key_id = self.access_key_id.clone();
        let access_key_secret = self.access_key_secret.clone();
        let force = ctx.force;
        BoxedProbe::new(async move {
            vec![aliyun::fetch(&svc, &label, &access_key_id, &access_key_secret, force).await]
        })
    }
}

/// The collectors for one sampling round, in the order their results are listed.
pub(super) fn collectors(app: &AppSettings) -> Vec<Box<dyn QuotaCollector>> {
    let mut list: Vec<Box<dyn QuotaCollector>> = vec![
        Box::new(CodexCollector),
        Box::new(KimiCollector),
        Box::new(AntigravityCollector),
        Box::new(DshCollector),
    ];
    if app.aliyun_quota.is_configured() {
        list.push(Box::new(AliyunCollector {
            label: app.aliyun_quota.label.clone(),
            access_key_id: app.aliyun_quota.access_key_id.clone(),
            access_key_secret: app.aliyun_quota.access_key_secret.clone(),
        }));
    }
    list.extend(
        app.kimi_quota_accounts
            .iter()
            .filter(|(_, account)| !account.api_key.is_empty())
            .map(|(key, account)| {
                Box::new(NamedKimiCollector {
                    account_key: format!("kimi:{key}"),
                    label: format!("Kimi Code · {}", account.label),
                    api_key: account.api_key.clone(),
                }) as Box<dyn QuotaCollector>
            }),
    );
    list
}

/// Everything one sampling round produced.
pub(crate) struct Collection {
    /// One card per account, with the readings omp recorded already merged in.
    pub cards: Vec<ProviderQuota>,
    /// How each reading omp recorded was resolved.
    pub omp_accounts: Vec<OmpAccountState>,
}

/// What the tools that only record their quota observed recently.
#[derive(Default)]
struct Recorded {
    /// The most recent reading omp recorded for each account.
    readings: Vec<omp_history::OmpReading>,
    /// The cards kept in the quota database, which may hold newer readings.
    stored: Vec<ProviderQuota>,
    /// The card of this device's `ZCode` account.
    zcode: Option<ProviderQuota>,
}

fn recorded(ctx: &Arc<CollectContext>) -> Recorded {
    let now_ms = Utc::now().timestamp_millis();
    let mut rows = Vec::new();
    for root in &ctx.omp_roots {
        rows.extend(omp_history::read(root, now_ms));
    }
    Recorded {
        readings: omp_history::readings(&rows, now_ms),
        stored: store::providers(&ctx.data_dir),
        zcode: registry::provider_for_tool(Tool::Zcode.id()).map(|def| {
            let result = zcode_plan::read(&ctx.zcode_roots, now_ms);
            zcode_plan::card_from_result(def, result.as_ref())
        }),
    }
}

/// Run every collector, then add what the recording tools observed. The cards
/// come back in collector order, followed by accounts only omp reports and by
/// the `ZCode` account.
pub(super) async fn collect(svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> Collection {
    let probes = collectors(&ctx.app)
        .iter()
        .map(|collector| collector.probe(svc, ctx))
        .collect();
    let mut cards: Vec<ProviderQuota> =
        in_probe_order(probes).await.into_iter().flatten().collect();
    let recorded_ctx = Arc::clone(ctx);
    let Recorded {
        readings,
        stored,
        zcode,
    } = tokio::task::spawn_blocking(move || recorded(&recorded_ctx))
        .await
        .unwrap_or_default();
    let omp_accounts = omp_history::resolve(&mut cards, readings, &stored);
    cards.extend(zcode);
    Collection {
        cards,
        omp_accounts,
    }
}

/// Run probes concurrently, at most [`MAX_CONCURRENT_PROBES`] at a time, and
/// return their results in the order the probes were listed.
async fn in_probe_order<T>(probes: Vec<BoxedProbe<T>>) -> Vec<T> {
    let mut results: Vec<(usize, T)> = stream::iter(probes.into_iter().enumerate())
        .map(|(index, probe)| async move { (index, probe.await) })
        .buffer_unordered(MAX_CONCURRENT_PROBES)
        .collect()
        .await;
    results.sort_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::app_settings::KimiQuotaAccount;

    #[tokio::test]
    async fn results_keep_collector_order_whatever_finishes_first() {
        let probes: Vec<BoxedProbe<&'static str>> = vec![
            BoxedProbe::new(async {
                tokio::time::sleep(Duration::from_millis(30)).await;
                "first"
            }),
            BoxedProbe::new(async { "second" }),
            BoxedProbe::new(async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                "third"
            }),
        ];
        assert_eq!(in_probe_order(probes).await, ["first", "second", "third"]);
    }

    #[tokio::test]
    async fn every_probe_runs_even_when_there_are_more_than_the_concurrency_limit() {
        let probes: Vec<BoxedProbe<u8>> = (0_u8..10)
            .map(|n| BoxedProbe::new(async move { n }))
            .collect();
        assert_eq!(in_probe_order(probes).await, (0_u8..10).collect::<Vec<_>>());
    }

    #[test]
    fn named_accounts_without_a_key_get_no_collector() {
        let mut app = AppSettings::default();
        app.kimi_quota_accounts.insert(
            "with-key".to_owned(),
            KimiQuotaAccount {
                label: "Work".to_owned(),
                api_key: "secret".to_owned(),
            },
        );
        app.kimi_quota_accounts.insert(
            "no-key".to_owned(),
            KimiQuotaAccount {
                label: "Empty".to_owned(),
                api_key: String::new(),
            },
        );
        let list = collectors(&app);
        assert_eq!(
            list.len(),
            5,
            "Codex, Kimi, Antigravity, DeepSeek and the one named account"
        );
    }
}
