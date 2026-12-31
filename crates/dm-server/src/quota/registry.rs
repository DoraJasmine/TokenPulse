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
    /// Normalized `model_provider` prefixes/names recorded by multi-provider tools
    /// (such as Oh My Pi, Kimi Code, dsh) that spend this provider's quota.
    pub provider_aliases: &'static [&'static str],
    /// Normalized `model_resolved` hints used when `model_provider` is absent.
    pub model_hints: &'static [&'static str],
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
        provider_aliases: &["openai", "openai-codex", "codex", "chatgpt"],
        model_hints: &["gpt-", "gpt5", "gpt4", "codex", "o1", "o3", "o4"],
        configurable: true,
    },
    QuotaProviderDef {
        id: "kimi",
        tool: Some(Tool::KimiCode),
        label: "Kimi Code",
        mode: ProviderMode::ActiveWindow,
        supports_attribution: true,
        provider_aliases: &["kimi", "kimi-code", "moonshot", "moonshotai"],
        model_hints: &["kimi", "moonshot"],
        configurable: true,
    },
    QuotaProviderDef {
        id: "antigravity",
        tool: Some(Tool::Antigravity),
        label: "Antigravity",
        mode: ProviderMode::ActiveWindow,
        supports_attribution: true,
        provider_aliases: &["antigravity", "google-antigravity"],
        model_hints: &[],
        configurable: true,
    },
    QuotaProviderDef {
        id: "zhipu",
        tool: Some(Tool::Zcode),
        label: "ZCode",
        mode: ProviderMode::PassiveWindow,
        supports_attribution: false,
        provider_aliases: &[
            "zhipu",
            "zhipu-coding-plan",
            "zhipuai",
            "bigmodel",
            "glm",
            "zai",
            "z-ai",
        ],
        model_hints: &["glm-"],
        configurable: false,
    },
    // Its quota is a balance rather than a window.
    QuotaProviderDef {
        id: "deepseek",
        tool: Some(Tool::Dsh),
        label: "DeepSeek",
        mode: ProviderMode::ActiveBalance,
        supports_attribution: false,
        provider_aliases: &["deepseek", "deepseek-official", "deepseek-account"],
        model_hints: &["deepseek"],
        configurable: false,
    },
    // Account-level Alibaba Cloud balance & cash vouchers shared with Bailian (Model Studio).
    QuotaProviderDef {
        id: "aliyun",
        tool: None,
        label: "阿里云百炼",
        mode: ProviderMode::ActiveBalance,
        supports_attribution: false,
        provider_aliases: &[],
        model_hints: &[],
        configurable: true,
    },
    // No CLI of its own spends this plan on this machine; the cards come from
    // the readings Oh My Pi records.
    QuotaProviderDef {
        id: "google",
        tool: None,
        label: "Google AI",
        mode: ProviderMode::PassiveWindow,
        supports_attribution: false,
        provider_aliases: &["google", "google-ai", "google-gemini", "gemini", "vertex"],
        model_hints: &["gemini"],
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
    let normalized = match dm_core::base_tool_from_key(tool) {
        Some(base) => base.id(),
        None => tool,
    };
    provider == normalized || provider_for_tool(normalized).is_some_and(|def| def.id == provider)
}

fn provider_alias_matches(normalized_provider: &str, alias: &str) -> bool {
    normalized_provider == alias
        || normalized_provider
            .strip_prefix(alias)
            .is_some_and(|rest| rest.starts_with(['-', '_', '/', ':', '.']))
}

fn model_hint_matches(model_lower: &str, hint: &str) -> bool {
    let leaf = model_lower.rsplit('/').next().unwrap_or(model_lower);
    match hint {
        "o1" | "o3" | "o4" => {
            leaf == hint
                || leaf
                    .strip_prefix(hint)
                    .is_some_and(|rest| rest.starts_with(['-', '_', '.']))
        }
        other => leaf.contains(other) || model_lower.contains(other),
    }
}

/// Infer which registered quota provider a usage record spends.
///
/// Resolution order is intentionally universal and extensible across any tool:
/// 1. Native `Antigravity` records default to `"antigravity"` (covering both
///    Gemini and 3P Claude buckets) unless `model_provider` explicitly names a
///    different registered non-Google provider.
/// 2. Explicit `model_provider` matched against declarative `PROVIDERS[*].provider_aliases`.
/// 3. `model_resolved` matched against declarative `PROVIDERS[*].model_hints`
///    (handles tools like `kimi-code` or `omp` calling Gemini/OpenAI/etc. even
///    when `model_provider` is omitted).
/// 4. Fallback to `provider_for_tool(base_tool.id())` only when `model_provider`
///    was not set to an explicitly foreign provider.
pub(crate) fn infer_usage_provider(
    base_tool: Tool,
    model_provider: Option<&str>,
    model_resolved: &str,
) -> Option<&'static str> {
    let raw_provider = model_provider
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    if base_tool == Tool::Antigravity {
        if let Some(mp) = raw_provider.as_deref() {
            if provider_alias_matches(mp, "antigravity")
                || provider_alias_matches(mp, "google")
                || provider_alias_matches(mp, "gemini")
                || provider_alias_matches(mp, "anthropic")
                || provider_alias_matches(mp, "claude")
            {
                return Some("antigravity");
            }
            for def in PROVIDERS {
                if def.id != "google"
                    && def
                        .provider_aliases
                        .iter()
                        .any(|alias| provider_alias_matches(mp, alias))
                {
                    return Some(def.id);
                }
            }
            // An explicit third-party proxy (e.g. openrouter, bailian) must not be
            // attributed to an official Antigravity quota account.
            return None;
        }
        return Some("antigravity");
    }

    if let Some(mp) = raw_provider.as_deref() {
        for def in PROVIDERS {
            if def
                .provider_aliases
                .iter()
                .any(|alias| provider_alias_matches(mp, alias))
            {
                return Some(def.id);
            }
        }
        // An explicit non-empty `model_provider` that matches no registered official
        // provider alias (e.g. `openrouter`, `bailian`, `together`) is an external API
        // or proxy; fail closed instead of guessing from `model_resolved`.
        return None;
    }

    let model_lower = model_resolved.trim().to_ascii_lowercase();
    if !model_lower.is_empty() {
        for def in PROVIDERS {
            if def
                .model_hints
                .iter()
                .any(|hint| model_hint_matches(&model_lower, hint))
            {
                return Some(def.id);
            }
        }
    }

    provider_for_tool(base_tool.id()).map(|def| def.id)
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

    #[test]
    fn infer_usage_provider_handles_multi_provider_tools_universally() {
        // Kimi Code spending both native Kimi and external Gemini quota.
        assert_eq!(
            infer_usage_provider(Tool::KimiCode, Some("kimi-code"), "kimi-for-coding"),
            Some("kimi")
        );
        assert_eq!(
            infer_usage_provider(Tool::KimiCode, Some("gemini"), "gemini-2.5-pro"),
            Some("google")
        );
        assert_eq!(
            infer_usage_provider(Tool::KimiCode, None, "gemini-2.5-flash"),
            Some("google")
        );
        assert_eq!(
            infer_usage_provider(Tool::KimiCode, None, "k2p5"),
            Some("kimi")
        );

        // Oh My Pi spending multiple upstream providers.
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("openai-codex"), "gpt-5.3-codex"),
            Some("openai")
        );
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("kimi-code"), "k2p5"),
            Some("kimi")
        );
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("google-ai-ultra"), "gemini-2.5-pro"),
            Some("google")
        );
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("google-antigravity"), "gemini-2.5-pro"),
            Some("antigravity")
        );
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("zhipu-coding-plan"), "glm-4.7"),
            Some("zhipu")
        );

        // Antigravity keeps both Gemini and 3P Claude under antigravity.
        assert_eq!(
            infer_usage_provider(Tool::Antigravity, Some("anthropic"), "claude-opus-4-6"),
            Some("antigravity")
        );
        assert_eq!(
            infer_usage_provider(Tool::Antigravity, None, "gemini-3-pro"),
            Some("antigravity")
        );

        // dsh spending DeepSeek or Gemini.
        assert_eq!(
            infer_usage_provider(Tool::Dsh, Some("deepseek-account"), "deepseek-chat"),
            Some("deepseek")
        );
        assert_eq!(
            infer_usage_provider(Tool::Dsh, Some("gemini"), "gemini-2.5-pro"),
            Some("google")
        );

        // Claude Code on Anthropic has no registered quota provider; o3/sonnet don't false-match.
        assert_eq!(
            infer_usage_provider(Tool::ClaudeCode, Some("anthropic"), "claude-sonnet-4-6"),
            None
        );
        assert_eq!(
            infer_usage_provider(Tool::Omp, None, "o3-mini"),
            Some("openai")
        );

        // Explicit external proxies must fail closed and never be attributed to official plans.
        assert_eq!(
            infer_usage_provider(Tool::Omp, Some("openrouter"), "gpt-5"),
            None
        );
        assert_eq!(
            infer_usage_provider(Tool::KimiCode, Some("bailian"), "gemini-2.5-pro"),
            None
        );
        assert_eq!(
            infer_usage_provider(Tool::Antigravity, Some("openrouter"), "gemini-2.5-pro"),
            None
        );
    }
}
