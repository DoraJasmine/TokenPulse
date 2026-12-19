//! Static descriptions of every quota provider this build understands.
//!
//! A provider is the account system a plan belongs to, such as `openai` for Codex.
//! It is distinct from the CLI tool that spends the plan.

use dm_core::Tool;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct QuotaProviderDef {
    /// Stable API and storage identifier.
    pub id: &'static str,
    /// The usage tool whose records this provider's plan pays for.
    pub tool: Option<Tool>,
    /// Default card label.
    pub label: &'static str,
}

const PROVIDERS: &[QuotaProviderDef] = &[
    QuotaProviderDef {
        id: "openai",
        tool: Some(Tool::Codex),
        label: "Codex (OpenAI)",
    },
    QuotaProviderDef {
        id: "kimi",
        tool: Some(Tool::KimiCode),
        label: "Kimi Code",
    },
    QuotaProviderDef {
        id: "antigravity",
        tool: Some(Tool::Antigravity),
        label: "Antigravity",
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
        assert_eq!(provider_def("OpenAI"), None);
        assert_eq!(provider_def(""), None);
    }
}
