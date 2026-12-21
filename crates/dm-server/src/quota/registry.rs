//! Static descriptions of every quota provider this build understands.
//!
//! A provider is the account system a plan belongs to, such as `openai` for Codex.
//! It is distinct from the CLI tool that spends the plan.

use dm_core::Tool;

/// High-level collection/reading shape for a registered provider.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProviderMode {
    /// Active probe reporting time/usage windows (trends supported).
    ActiveWindow,
    /// Active probe reporting monetary balances (no window trends).
    ActiveBalance,
    /// Passive/external log observer reporting time/usage windows.
    PassiveWindow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct QuotaProviderDef {
    /// Stable API and storage identifier.
    pub id: &'static str,
    /// The usage tool whose records this provider's plan pays for.
    pub tool: Option<Tool>,
    /// Default card label.
    pub label: &'static str,
    /// Collection and reading mode.
    pub mode: ProviderMode,
    /// Whether interval usage attribution is defined for this provider.
    pub supports_attribution: bool,
    /// Whether this build exposes a dedicated configuration section for it.
    pub configurable: bool,
}

impl QuotaProviderDef {
    pub(crate) const fn mode_str(self) -> &'static str {
        match self.mode {
            ProviderMode::ActiveWindow => "active_window",
            ProviderMode::ActiveBalance => "active_balance",
            ProviderMode::PassiveWindow => "passive_window",
        }
    }
}

const PROVIDERS: &[QuotaProviderDef] = &[
    QuotaProviderDef {
        id: "openai",
        tool: Some(Tool::Codex),
        label: "Codex (OpenAI)",
        mode: ProviderMode::ActiveWindow,
        supports_attribution: true,
        configurable: true,
    },
    QuotaProviderDef {
        id: "kimi",
        tool: Some(Tool::KimiCode),
        label: "Kimi Code",
        mode: ProviderMode::ActiveWindow,
        supports_attribution: true,
        configurable: true,
    },
    QuotaProviderDef {
        id: "antigravity",
        tool: Some(Tool::Antigravity),
        label: "Antigravity",
        mode: ProviderMode::ActiveWindow,
        supports_attribution: true,
        configurable: true,
    },
    QuotaProviderDef {
        id: "zhipu",
        tool: Some(Tool::Zcode),
        label: "ZCode",
        mode: ProviderMode::PassiveWindow,
        supports_attribution: false,
        configurable: false,
    },
    // Its quota is a balance rather than a window.
    QuotaProviderDef {
        id: "deepseek",
        tool: Some(Tool::Dsh),
        label: "DeepSeek",
        mode: ProviderMode::ActiveBalance,
        supports_attribution: false,
        configurable: false,
    },
    // No CLI of its own spends this plan on this machine; the cards come from
    // the readings Oh My Pi records.
    QuotaProviderDef {
        id: "google",
        tool: None,
        label: "Google AI",
        mode: ProviderMode::PassiveWindow,
        supports_attribution: false,
        configurable: false,
    },
];

pub(crate) fn provider_def(id: &str) -> Option<&'static QuotaProviderDef> {
    PROVIDERS.iter().find(|def| def.id == id)
}

/// Every registered provider, in registry order.
pub(crate) fn all_providers() -> &'static [QuotaProviderDef] {
    PROVIDERS
}

/// The provider whose plan is spent by `tool_id`, when exactly one is registered.
pub(crate) fn provider_for_tool(tool_id: &str) -> Option<&'static QuotaProviderDef> {
    PROVIDERS
        .iter()
        .find(|def| def.tool.is_some_and(|tool| tool.id() == tool_id))
}

/// Whether a `tool` filter selects this provider. The filter accepts either a
/// provider id (`openai`) or the id of the tool its plan pays for (`codex`).
pub(crate) fn provider_matches_tool(provider: &str, tool: &str) -> bool {
    if tool.is_empty() || tool == "all" {
        return true;
    }
    provider == tool || provider_for_tool(tool).is_some_and(|def| def.id == provider)
}

/// What the account id that Oh My Pi stores for a vendor is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OmpAccountIdKind {
    /// The credential itself, as with a Kimi API key. Its digest is the
    /// fingerprint `TokenPulse` already knows the account by.
    Credential,
    /// An id the vendor issues, as with a `ChatGPT` account. Its digest is the
    /// subject `TokenPulse` already knows the account by.
    Subject,
}

/// One vendor as Oh My Pi names it, joined to the quota provider its plan belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OmpVendor {
    pub def: &'static QuotaProviderDef,
    pub id_kind: OmpAccountIdKind,
    /// The plan tier when omp encodes it in the vendor name, such as `google-ai-ultra`.
    pub plan_type: Option<String>,
}

/// `name` is the provider name omp records, such as `kimi-code`. A vendor this
/// build has no verified join for yields `None`, so its readings are not guessed.
pub(crate) fn omp_vendor(name: &str) -> Option<OmpVendor> {
    // `(name omp records, provider, what the account id is, plan tier follows the name)`.
    const RULES: &[(&str, &str, OmpAccountIdKind, bool)] = &[
        ("kimi-code", "kimi", OmpAccountIdKind::Credential, false),
        ("openai-codex", "openai", OmpAccountIdKind::Subject, false),
        ("google-ai-", "google", OmpAccountIdKind::Subject, true),
    ];
    let (def, id_kind, plan_type) = RULES.iter().find_map(|(known, provider, id_kind, tier)| {
        let rest = name.strip_prefix(known)?;
        let plan_type = match (*tier, rest.is_empty()) {
            // A tier is either absent from the name or the whole remainder.
            (true, true) | (false, false) => return None,
            (true, false) => Some(rest.to_ascii_lowercase()),
            (false, true) => None,
        };
        Some((provider_def(provider)?, *id_kind, plan_type))
    })?;
    Some(OmpVendor {
        def,
        id_kind,
        plan_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_ids_are_unique_and_their_tools_exist() {
        for (index, def) in PROVIDERS.iter().enumerate() {
            assert!(!def.id.is_empty() && def.id == def.id.trim());
            assert_ne!(def.label, "");
            if let Some(tool) = def.tool {
                assert_eq!(tool.id(), tool.id().trim());
            }
            assert!(
                !PROVIDERS[..index].iter().any(|other| other.id == def.id),
                "duplicate provider {}",
                def.id
            );
        }
    }

    #[test]
    fn lookup_accepts_only_registered_ids() {
        assert_eq!(
            provider_def("openai").map(|def| def.label),
            Some("Codex (OpenAI)")
        );
        assert_eq!(provider_for_tool("zcode").map(|def| def.id), Some("zhipu"));
        assert_eq!(provider_def("OpenAI"), None);
        assert_eq!(provider_def(""), None);
    }

    #[test]
    fn omp_vendors_join_only_where_the_account_id_is_known_to_match() {
        let kimi = omp_vendor("kimi-code").expect("kimi-code is joined");
        assert_eq!(kimi.def.id, "kimi");
        assert_eq!(kimi.id_kind, OmpAccountIdKind::Credential);
        assert_eq!(kimi.plan_type, None);
        let codex = omp_vendor("openai-codex").expect("openai-codex is joined");
        assert_eq!(codex.def.id, "openai");
        assert_eq!(codex.id_kind, OmpAccountIdKind::Subject);
        let google = omp_vendor("google-ai-ultra").expect("google-ai-ultra is joined");
        assert_eq!(google.def.id, "google");
        assert_eq!(google.plan_type.as_deref(), Some("ultra"));
        // Nothing verifies which account id these carry, so they stay unread.
        assert_eq!(omp_vendor("google-antigravity"), None);
        assert_eq!(omp_vendor("google-gemini"), None);
        assert_eq!(omp_vendor("google-ai"), None);
        assert_eq!(omp_vendor(""), None);
    }
}
