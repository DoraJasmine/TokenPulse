//! Collector outcomes. Failures deliberately cannot carry quota windows.

use chrono::{DateTime, Utc};

use super::QuotaWindow;
use super::identity::{AccountIdentity, Provider};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LaneId {
    pub(crate) provider: Provider,
    pub(crate) id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Origin {
    pub(crate) device: String,
    pub(crate) lane: LaneId,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct MetadataPatch {
    /// `None` means unknown and must not erase a previously observed plan.
    pub(crate) plan_type: Option<String>,
}

impl MetadataPatch {
    /// Apply a newer observation. A present new plan may replace an old plan;
    /// an absent plan leaves the previous value untouched.
    pub(crate) fn merge_plan(&self, previous: &mut Option<String>) {
        if self.plan_type.is_some() {
            previous.clone_from(&self.plan_type);
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct QuotaPayload {
    pub(crate) windows: Vec<QuotaWindow>,
    pub(crate) fetched_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub(crate) struct ValidProbe {
    pub(crate) origin: Origin,
    pub(crate) identity: AccountIdentity,
    pub(crate) quota: Option<QuotaPayload>,
    pub(crate) metadata: MetadataPatch,
}

#[derive(Clone, Debug)]
pub(crate) struct SignedOutEvidence {
    pub(crate) origin: Origin,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UnavailableReason {
    Timeout,
    HubNotRunning,
    IdentityUnavailable,
    QuotaUnavailable,
    CredentialsRejected,
    InvalidResponse,
}

#[derive(Clone, Debug)]
pub(crate) struct ProbeFailure {
    pub(crate) origin: Origin,
    pub(crate) reason: UnavailableReason,
}

#[derive(Clone, Debug)]
pub(crate) enum ProbeOutcome {
    Valid(ValidProbe),
    #[expect(
        dead_code,
        reason = "Authoritative signed-out transitions are consumed by the Phase 2 lane reducer"
    )]
    SignedOut(SignedOutEvidence),
    Unavailable(ProbeFailure),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_identity_with_missing_plan_keeps_previous_plan() {
        let mut previous = Some("Google AI Pro · Trial".to_owned());
        MetadataPatch { plan_type: None }.merge_plan(&mut previous);
        assert_eq!(previous.as_deref(), Some("Google AI Pro · Trial"));
    }

    #[test]
    fn newer_present_plan_can_replace_old_plan() {
        let mut previous = Some("Google AI Pro · Trial".to_owned());
        MetadataPatch {
            plan_type: Some("Google AI Ultra 5x".to_owned()),
        }
        .merge_plan(&mut previous);
        assert_eq!(previous.as_deref(), Some("Google AI Ultra 5x"));
    }
}
