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
