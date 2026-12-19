//! One probe per registered source. A collector turns local credentials into
//! provider snapshots; the sampler runs every collector and merges the results.
//!
//! Collectors return the existing `ProviderQuota` shape, so storage, caching and
//! sync keep working unchanged. A failed probe returns an unavailable snapshot
//! with a reason code instead of an error.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use futures_util::{StreamExt, stream};

use super::{AppSettings, ProviderQuota, QuotaService, antigravity};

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
            vec![
                svc.fetch_codex(&ctx.data_dir, &ctx.codex_roots, ctx.app.codex_quota_oauth)
                    .await,
            ]
        })
    }
}

struct KimiCollector;

impl QuotaCollector for KimiCollector {
    fn probe(&self, svc: &Arc<QuotaService>, ctx: &Arc<CollectContext>) -> ProbeFuture {
        let svc = Arc::clone(svc);
        let ctx = Arc::clone(ctx);
        BoxedProbe::new(async move {
            vec![
                svc.fetch_kimi(&ctx.data_dir, &ctx.kimi_roots, &ctx.app.kimi_api_key)
                    .await,
            ]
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

/// The collectors for one sampling round, in the order their results are listed.
pub(super) fn collectors(app: &AppSettings) -> Vec<Box<dyn QuotaCollector>> {
    let mut list: Vec<Box<dyn QuotaCollector>> = vec![
        Box::new(CodexCollector),
        Box::new(KimiCollector),
        Box::new(AntigravityCollector),
    ];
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

/// Run every collector and return one flat snapshot list in collector order.
pub(super) async fn collect(
    svc: &Arc<QuotaService>,
    ctx: &Arc<CollectContext>,
) -> Vec<ProviderQuota> {
    let probes = collectors(&ctx.app)
        .iter()
        .map(|collector| collector.probe(svc, ctx))
        .collect();
    in_probe_order(probes).await.into_iter().flatten().collect()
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
            4,
            "Codex, Kimi, Antigravity and the one named account"
        );
    }
}
