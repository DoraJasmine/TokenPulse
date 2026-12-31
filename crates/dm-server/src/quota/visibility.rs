//! Display-side visibility of quota providers.
//!
//! Hiding a provider changes only what the read endpoints return. Sampling,
//! storage and peer sharing never consult this module.

use std::collections::BTreeSet;

use dm_core::Tool;
use serde::Serialize;

use super::ProviderQuota;
use crate::app_settings::AppSettings;

/// A card is usable.
pub const TOOL_AVAILABLE: &str = "available";
/// Cards exist but none is usable.
pub const TOOL_UNAVAILABLE: &str = "unavailable";
/// The device and its peers have no card for the provider.
pub const TOOL_ABSENT: &str = "absent";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaToolCapabilities {
    pub mode: &'static str,
    pub configurable: bool,
    pub supports_attribution: bool,
}

/// One registered provider as the settings switch list shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaToolState {
    pub provider: String,
    /// The usage tool the provider pays for, or the provider id when there is none.
    pub tool: String,
    pub label: String,
    pub hidden: bool,
    /// One of [`TOOL_AVAILABLE`], [`TOOL_UNAVAILABLE`] or [`TOOL_ABSENT`].
    pub status: &'static str,
    /// Cards from this device and its peers, counted before hiding.
    pub accounts: usize,
    pub capabilities: QuotaToolCapabilities,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct QuotaVisibility {
    hidden: BTreeSet<String>,
}

impl QuotaVisibility {
    pub(crate) fn from_settings(app: &AppSettings) -> Self {
        Self {
            hidden: app.hidden_quota_tools.iter().cloned().collect(),
        }
    }

    pub(crate) fn is_hidden(&self, provider: &str) -> bool {
        self.hidden.contains(provider)
    }
}

/// Drop hidden providers from both card lists and describe every registered
/// provider, including the hidden ones so the settings can list them.
pub(crate) fn apply_tool_visibility(
    providers: &mut Vec<ProviderQuota>,
    historical: &mut Vec<ProviderQuota>,
    visibility: &QuotaVisibility,
) -> Vec<QuotaToolState> {
    let mut states: Vec<QuotaToolState> = super::registry::all_providers()
        .iter()
        .map(|def| QuotaToolState {
            provider: def.id.to_owned(),
            tool: def.tool.map_or(def.id, Tool::id).to_owned(),
            label: def.label.to_owned(),
            hidden: visibility.is_hidden(def.id),
            status: TOOL_ABSENT,
            accounts: 0,
            capabilities: QuotaToolCapabilities {
                mode: def.mode_str(),
                configurable: def.configurable,
                supports_attribution: def.supports_attribution,
            },
        })
        .collect();
    for quota in providers.iter().chain(historical.iter()) {
        let Some(state) = states
            .iter_mut()
            .find(|state| state.provider == quota.provider)
        else {
            continue;
        };
        state.accounts += 1;
        if quota.available {
            state.status = TOOL_AVAILABLE;
        } else if state.status == TOOL_ABSENT {
            state.status = TOOL_UNAVAILABLE;
        }
    }
    providers.retain(|quota| !visibility.is_hidden(&quota.provider));
    historical.retain(|quota| !visibility.is_hidden(&quota.provider));
    states
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(provider: &str, available: bool) -> ProviderQuota {
        ProviderQuota {
            provider: provider.to_owned(),
            tool: provider.to_owned(),
            label: provider.to_owned(),
            available,
            reason: None,
            source: None,
            plan_type: None,
            credits_balance: None,
            reset_credits: None,
            account_key: format!("{provider}:1111222233334444"),
            fetched_at: None,
            windows: Vec::new(),
            device: "local".to_owned(),
            device_label: "本机".to_owned(),
            balances: None,
            account_state: None,
            transport_source: None,
            freshness: None,
            last_error: None,
        }
    }

    fn visibility(hidden: &[&str]) -> QuotaVisibility {
        QuotaVisibility {
            hidden: hidden.iter().map(|id| (*id).to_owned()).collect(),
        }
    }

    #[test]
    fn hidden_providers_leave_both_lists_but_stay_in_the_catalog() {
        let mut providers = vec![card("openai", true), card("kimi", true)];
        let mut historical = vec![card("kimi", false)];
        let states = apply_tool_visibility(&mut providers, &mut historical, &visibility(&["kimi"]));

        assert_eq!(
            providers
                .iter()
                .map(|q| q.provider.as_str())
                .collect::<Vec<_>>(),
            ["openai"]
        );
        assert!(historical.is_empty());

        let kimi = &states[1];
        assert!(kimi.hidden);
        // Both cards were counted before the provider was removed.
        assert_eq!(kimi.accounts, 2);
        assert_eq!(kimi.status, TOOL_AVAILABLE);
        assert_eq!(kimi.tool, "kimi-code");
        assert_eq!(kimi.label, "Kimi Code");
    }

    #[test]
    fn every_registered_provider_is_listed_with_its_own_status() {
        let mut providers = vec![card("antigravity", false)];
        let mut historical = Vec::new();
        let states =
            apply_tool_visibility(&mut providers, &mut historical, &QuotaVisibility::default());

        assert_eq!(providers.len(), 1, "nothing is hidden by default");
        let listed: Vec<(&str, &str, usize)> = states
            .iter()
            .map(|state| (state.provider.as_str(), state.status, state.accounts))
            .collect();
        assert_eq!(
            listed,
            [
                ("openai", TOOL_ABSENT, 0),
                ("kimi", TOOL_ABSENT, 0),
                ("antigravity", TOOL_UNAVAILABLE, 1),
                ("zhipu", TOOL_ABSENT, 0),
                ("deepseek", TOOL_ABSENT, 0),
                ("aliyun", TOOL_ABSENT, 0),
                ("google", TOOL_ABSENT, 0),
            ]
        );
        assert!(states.iter().all(|state| !state.hidden));
    }

    #[test]
    fn a_usable_card_wins_over_an_unusable_one() {
        let mut providers = vec![card("openai", false), card("openai", true)];
        let mut historical = Vec::new();
        let states =
            apply_tool_visibility(&mut providers, &mut historical, &QuotaVisibility::default());
        assert_eq!(states[0].status, TOOL_AVAILABLE);
    }

    #[test]
    fn a_provider_this_build_does_not_know_cannot_be_hidden() {
        let mut app = AppSettings::default();
        app.apply_patch(crate::app_settings::AppSettingsPatch {
            hidden_quota_tools: Some(vec!["unknown-vendor".into(), "kimi".into()]),
            ..crate::app_settings::AppSettingsPatch::default()
        });
        let visibility = QuotaVisibility::from_settings(&app);
        assert!(!visibility.is_hidden("unknown-vendor"));
        assert!(visibility.is_hidden("kimi"));
    }
}
