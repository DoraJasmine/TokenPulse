use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSql, ToSqlOutput, ValueRef};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AccountLifecycle {
    Active,
    Switched,
    SignedOut,
    Cached,
}

impl AccountLifecycle {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Switched => "switched",
            Self::SignedOut => "signed_out",
            Self::Cached => "cached",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        match value {
            "active" => Some(Self::Active),
            "switched" => Some(Self::Switched),
            "signed_out" => Some(Self::SignedOut),
            "cached" => Some(Self::Cached),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeHealth {
    Fresh,
    Stale,
}

impl ProbeHealth {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Fresh => "fresh",
            Self::Stale => "stale",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        match value {
            "fresh" => Some(Self::Fresh),
            "stale" => Some(Self::Stale),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnavailableReason {
    Timeout,
    HubNotRunning,
    IdentityUnavailable,
    QuotaUnavailable,
    CredentialsRejected,
    InvalidResponse,
}

impl UnavailableReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::HubNotRunning => "hub_not_running",
            Self::IdentityUnavailable => "identity_unavailable",
            Self::QuotaUnavailable => "quota_unavailable",
            Self::CredentialsRejected => "credentials_rejected",
            Self::InvalidResponse => "invalid_response",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        match value {
            "timeout" => Some(Self::Timeout),
            "hub_not_running" => Some(Self::HubNotRunning),
            "identity_unavailable" => Some(Self::IdentityUnavailable),
            "quota_unavailable" => Some(Self::QuotaUnavailable),
            "credentials_rejected" => Some(Self::CredentialsRejected),
            "invalid_response" => Some(Self::InvalidResponse),
            _ => None,
        }
    }
}

macro_rules! impl_sql_text {
    ($type:ty, $description:literal) => {
        impl ToSql for $type {
            fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
                Ok(ToSqlOutput::Borrowed(ValueRef::Text(
                    self.as_str().as_bytes(),
                )))
            }
        }

        impl FromSql for $type {
            fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
                let text = value.as_str()?;
                Self::from_text(text).ok_or_else(|| {
                    FromSqlError::Other(format!("invalid {}: {text}", $description).into())
                })
            }
        }
    };
}

impl_sql_text!(AccountLifecycle, "quota account lifecycle");
impl_sql_text!(ProbeHealth, "quota probe health");
impl_sql_text!(UnavailableReason, "quota unavailable reason");

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LaneId {
    pub provider: String,
    pub device_id: String,
    pub lane_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountRecord {
    pub provider: String,
    pub canonical_key: String,
    pub identity_kind: String,
    pub origin: String,
    pub display_label: String,
    pub plan_type: Option<String>,
    pub lifecycle: AccountLifecycle,
    pub probe_health: ProbeHealth,
    pub unavailable_reason: Option<UnavailableReason>,
    pub unavailable_message: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub last_fresh_at: Option<i64>,
    /// Milliseconds since the Unix epoch.
    pub last_seen_at: Option<i64>,
    pub snapshot_json: Option<String>,
    pub hidden: bool,
    pub dismissed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SampleRecord {
    pub provider: String,
    pub canonical_key: String,
    pub device_id: Option<String>,
    pub window_key: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
    pub plan_type: Option<String>,
    pub capture_source: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub sampled_at_ms: i64,
    pub source: String,
    pub identity_kind: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AliasRecord {
    pub provider: String,
    pub alias_key: String,
    pub canonical_key: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservationStatus {
    Ok,
    SignedOut,
    Unavailable,
}

impl ObservationStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::SignedOut => "signed_out",
            Self::Unavailable => "unavailable",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        match value {
            "ok" => Some(Self::Ok),
            "signed_out" => Some(Self::SignedOut),
            "unavailable" => Some(Self::Unavailable),
            _ => None,
        }
    }
}

impl ToSql for ObservationStatus {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}

impl FromSql for ObservationStatus {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        Self::from_text(value.as_str()?).ok_or(FromSqlError::InvalidType)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservationRecord {
    pub provider: String,
    pub device_id: String,
    pub source_id: String,
    pub source_instance_id: String,
    pub current_account_key: Option<String>,
    pub last_success_json: Option<String>,
    pub last_success_at_ms: Option<i64>,
    pub last_attempt_status: ObservationStatus,
    pub last_attempt_error: Option<String>,
    pub last_attempt_at_ms: i64,
    pub content_hash: Option<String>,
    pub suppressed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct QuarantineRecord {
    pub sample: SampleRecord,
    pub reason: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LegacyImport {
    pub accounts: Vec<AccountRecord>,
    pub lanes: Vec<LaneRecord>,
    pub samples: Vec<SampleRecord>,
    pub aliases: Vec<AliasRecord>,
    pub quarantine: Vec<QuarantineRecord>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProbeSample {
    pub window_key: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
    pub capture_source: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub sampled_at_ms: i64,
    pub source: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FreshProbe {
    /// Milliseconds since the Unix epoch.
    pub fresh_at_ms: i64,
    pub snapshot_json: Option<String>,
    pub samples: Vec<ProbeSample>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ValidProbe {
    pub lane: LaneId,
    pub canonical_key: String,
    pub identity_kind: String,
    pub origin: String,
    pub display_label: String,
    /// `None` preserves an already observed plan.
    pub plan_type: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub observed_at_ms: i64,
    /// Identity-only valid probes leave snapshot and fresh timestamps unchanged.
    pub fresh: Option<FreshProbe>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnavailableProbe {
    pub lane: LaneId,
    pub reason: UnavailableReason,
    pub message: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub observed_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedOutProbe {
    pub lane: LaneId,
    /// Milliseconds since the Unix epoch.
    pub observed_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ProbeUpdate {
    Valid(ValidProbe),
    Unavailable(UnavailableProbe),
    SignedOut(SignedOutProbe),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaneRecord {
    pub lane: LaneId,
    pub canonical_key: Option<String>,
    pub last_error_reason: Option<String>,
    pub last_error_message: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub updated_at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransitionKind {
    Switch,
    SignedOut,
}

impl TransitionKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Switch => "switch",
            Self::SignedOut => "signed_out",
        }
    }

    fn from_text(value: &str) -> Option<Self> {
        match value {
            "switch" => Some(Self::Switch),
            "signed_out" => Some(Self::SignedOut),
            _ => None,
        }
    }
}

impl_sql_text!(TransitionKind, "quota transition kind");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransitionRecord {
    pub id: i64,
    pub lane: LaneId,
    pub from_key: Option<String>,
    pub to_key: Option<String>,
    pub kind: TransitionKind,
    /// Milliseconds since the Unix epoch.
    pub occurred_at_ms: i64,
}
