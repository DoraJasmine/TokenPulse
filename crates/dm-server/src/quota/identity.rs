//! Strong account identities and the wire `account_key` codec.
//!
//! A key is `<provider>:<identity>`. The identity shape decides how samples
//! group across devices; see [`AccountIdentity`].

use std::fmt;

use super::registry;

/// A quota provider known to the registry. Validation happens on lookup, so a
/// `Provider` always names a registered account system.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct Provider(&'static str);

impl Provider {
    pub(crate) const ANTIGRAVITY: Self = Self("antigravity");

    pub(crate) fn as_str(self) -> &'static str {
        self.0
    }

    pub(super) fn parse(value: &str) -> Option<Self> {
        registry::provider_def(value).map(|def| Self(def.id))
    }
}

fn valid_hash(value: &str) -> bool {
    value.len() == 16 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value.trim() == value
        && !value.chars().any(char::is_control)
        // Slugs reach file and path shaped code; keep traversal out of them.
        && !value.contains(['/', '\\'])
        && !value.contains("..")
}

fn valid_namespace(value: &str) -> bool {
    valid_slug(value)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":@_-.".contains(&b))
}

macro_rules! identity_component {
    ($name:ident, $validator:ident) => {
        #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub(crate) struct $name(String);

        impl $name {
            fn parse(value: &str) -> Option<Self> {
                $validator(value).then(|| Self(value.to_owned()))
            }

            pub(crate) fn as_str(&self) -> &str {
                &self.0
            }
        }
    };
}

identity_component!(SubjectHash, valid_hash);
identity_component!(AccountSlug, valid_slug);
identity_component!(CredentialFingerprint, valid_hash);
identity_component!(LocalNamespace, valid_namespace);

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum AccountIdentity {
    Verified {
        provider: Provider,
        subject: SubjectHash,
    },
    Named {
        provider: Provider,
        slug: AccountSlug,
    },
    Credential {
        provider: Provider,
        fingerprint: CredentialFingerprint,
    },
    DeviceLocal {
        provider: Provider,
        namespace: LocalNamespace,
    },
}

impl AccountIdentity {
    pub(crate) fn provider(&self) -> Provider {
        match self {
            Self::Verified { provider, .. }
            | Self::Named { provider, .. }
            | Self::Credential { provider, .. }
            | Self::DeviceLocal { provider, .. } => *provider,
        }
    }

    pub(crate) fn is_verified(&self) -> bool {
        matches!(self, Self::Verified { .. })
    }

    pub(crate) fn is_legacy_default(&self) -> bool {
        matches!(
            self,
            Self::DeviceLocal { namespace, .. }
                if namespace.as_str() == "default"
                    || namespace.as_str().starts_with("default@")
        )
    }

    /// The account a digest of a credential identifies.
    pub(crate) fn from_credential_hash(provider: &str, hash: &str) -> Option<Self> {
        Some(Self::Credential {
            provider: Provider::parse(provider)?,
            fingerprint: CredentialFingerprint::parse(hash)?,
        })
    }

    /// The account a digest of a vendor-issued account id identifies.
    pub(crate) fn from_subject_hash(provider: &str, hash: &str) -> Option<Self> {
        Some(Self::Verified {
            provider: Provider::parse(provider)?,
            subject: SubjectHash::parse(hash)?,
        })
    }

    /// Encode the existing external representation without changing the JSON contract.
    pub(crate) fn to_wire(&self) -> String {
        match self {
            Self::Verified { provider, subject } => {
                format!("{}:{}", provider.as_str(), subject.as_str())
            }
            Self::Named { provider, slug } => {
                format!("{}:{}", provider.as_str(), slug.as_str())
            }
            Self::Credential {
                provider,
                fingerprint,
            } => format!("{}:default:{}", provider.as_str(), fingerprint.as_str()),
            Self::DeviceLocal {
                provider,
                namespace,
            } => format!("{}:{}", provider.as_str(), namespace.as_str()),
        }
    }

    /// The wire key determines identity; capture source only affects ingest validation.
    ///
    /// Every provider shares one grammar. A 16-hex suffix is a verified subject,
    /// `default:<16-hex>` a credential fingerprint and any other slug a named
    /// account. `default` stays device-local, as does the legacy Antigravity CLI key.
    pub(crate) fn decode(provider: &str, account_key: &str) -> Result<Self, IdentityError> {
        let provider = Provider::parse(provider).ok_or(IdentityError::UnknownProvider)?;
        let suffix = account_key
            .strip_prefix(provider.as_str())
            .and_then(|rest| rest.strip_prefix(':'))
            .ok_or(IdentityError::InvalidAccountKey)?;

        if let Some(subject) = SubjectHash::parse(suffix) {
            return Ok(Self::Verified { provider, subject });
        }
        if suffix == "default" || suffix.starts_with("default@") {
            return Ok(Self::DeviceLocal {
                provider,
                namespace: LocalNamespace::parse(suffix).ok_or(IdentityError::InvalidAccountKey)?,
            });
        }
        if provider == Provider::ANTIGRAVITY
            && (suffix == "cli" || suffix.strip_prefix("cli:").is_some_and(valid_hash))
        {
            return Ok(Self::DeviceLocal {
                provider,
                namespace: LocalNamespace::parse(suffix).ok_or(IdentityError::InvalidAccountKey)?,
            });
        }
        if let Some(hash) = suffix.strip_prefix("default:")
            && let Some(fingerprint) = CredentialFingerprint::parse(hash)
        {
            return Ok(Self::Credential {
                provider,
                fingerprint,
            });
        }
        // `default:` is reserved for fingerprints so a key cannot change meaning
        // between the two shapes.
        if let Some(slug) = AccountSlug::parse(suffix)
            && !slug.as_str().starts_with("default:")
        {
            return Ok(Self::Named { provider, slug });
        }
        Err(IdentityError::InvalidAccountKey)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct AccountRef {
    pub(crate) device: String,
    pub(crate) identity: AccountIdentity,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IdentityError {
    UnknownProvider,
    InvalidAccountKey,
    VerifiedIdentityRequired,
}

impl fmt::Display for IdentityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownProvider => f.write_str("unknown quota provider"),
            Self::InvalidAccountKey => f.write_str("invalid quota account key"),
            Self::VerifiedIdentityRequired => {
                f.write_str("quota source requires a verified account identity")
            }
        }
    }
}

pub(crate) fn source_requires_verified(source: Option<&str>) -> bool {
    matches!(
        source,
        Some("hub-rpc" | "wsl-ide-hub-rpc" | "cli-hub-rpc" | "wham")
    )
}

/// Phase 1 ingest gate. Anonymous local sources remain supported, while an
/// official source that should have established identity cannot emit a fallback.
pub(crate) fn ingest_account(
    device: &str,
    provider: &str,
    account_key: &str,
    source: Option<&str>,
) -> Result<AccountRef, IdentityError> {
    let identity = AccountIdentity::decode(provider, account_key)?;
    debug_assert_eq!(identity.provider().as_str(), provider);
    if source_requires_verified(source) && !identity.is_verified() {
        return Err(IdentityError::VerifiedIdentityRequired);
    }
    Ok(AccountRef {
        device: device.to_owned(),
        identity,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_codec_preserves_all_existing_identity_shapes() {
        let cases = [
            (
                "antigravity",
                "antigravity:aaaa1111aaaa1111",
                Some("hub-rpc"),
            ),
            ("openai", "openai:1111222233334444", Some("wham")),
            ("kimi", "kimi:alpha", Some("api-key")),
            ("kimi", "kimi:default:1111222233334444", Some("api-key")),
            ("kimi", "kimi:default:1111222233334444", Some("oauth-login")),
            ("openai", "openai:default", Some("rollout")),
            (
                "antigravity",
                "antigravity:cli:1111222233334444",
                Some("agy-cli"),
            ),
        ];
        for (provider, key, source) in cases {
            let identity = ingest_account("local", provider, key, source)
                .expect("decode")
                .identity;
            assert_eq!(identity.to_wire(), key);
            assert_eq!(identity.provider().as_str(), provider);
        }
        assert!(matches!(
            AccountIdentity::decode("kimi", "kimi:alpha"),
            Ok(AccountIdentity::Named { .. })
        ));
        assert!(matches!(
            AccountIdentity::decode("kimi", "kimi:default:1111222233334444"),
            Ok(AccountIdentity::Credential { .. })
        ));
    }

    #[test]
    fn verified_sources_reject_anonymous_fallbacks_but_local_sources_remain_supported() {
        for (provider, key, source) in [
            ("antigravity", "antigravity:default", "hub-rpc"),
            ("antigravity", "antigravity:default", "wsl-ide-hub-rpc"),
            ("antigravity", "antigravity:default", "cli-hub-rpc"),
            ("openai", "openai:default", "wham"),
        ] {
            assert_eq!(
                ingest_account("local", provider, key, Some(source)),
                Err(IdentityError::VerifiedIdentityRequired)
            );
        }
        assert!(ingest_account("local", "openai", "openai:default", Some("rollout")).is_ok());
        assert!(
            ingest_account(
                "local",
                "antigravity",
                "antigravity:cli:1111222233334444",
                Some("agy-cli")
            )
            .is_ok()
        );
    }

    #[test]
    fn every_registered_provider_shares_the_key_grammar() {
        assert!(matches!(
            AccountIdentity::decode("openai", "openai:default:1111222233334444"),
            Ok(AccountIdentity::Credential { .. })
        ));
        assert!(matches!(
            AccountIdentity::decode("antigravity", "antigravity:work"),
            Ok(AccountIdentity::Named { .. })
        ));
        assert_eq!(
            AccountIdentity::decode("unknown-vendor", "unknown-vendor:1111222233334444"),
            Err(IdentityError::UnknownProvider)
        );
        assert_eq!(
            AccountIdentity::decode("kimi", "openai:1111222233334444"),
            Err(IdentityError::InvalidAccountKey)
        );
        assert_eq!(
            AccountIdentity::decode("kimi", "kimi:default:not-a-fingerprint"),
            Err(IdentityError::InvalidAccountKey)
        );
    }

    #[test]
    fn hashed_sources_produce_keys_that_decode_back_to_the_same_identity() {
        let credential = AccountIdentity::from_credential_hash("kimi", "1111222233334444")
            .expect("a credential digest is accepted");
        assert_eq!(credential.to_wire(), "kimi:default:1111222233334444");
        let subject = AccountIdentity::from_subject_hash("google", "aaaabbbbccccdddd")
            .expect("a subject digest is accepted");
        assert_eq!(subject.to_wire(), "google:aaaabbbbccccdddd");
        for identity in [&credential, &subject] {
            assert_eq!(
                AccountIdentity::decode(identity.provider().as_str(), &identity.to_wire()),
                Ok(identity.clone())
            );
        }
        // Only the two digest shapes are accepted, and only for registered providers.
        assert_eq!(
            AccountIdentity::from_credential_hash("google", "aaaabbbbccccdddd")
                .map(|identity| identity.to_wire()),
            Some("google:default:aaaabbbbccccdddd".to_owned())
        );
        assert!(AccountIdentity::from_subject_hash("kimi", "not-a-digest").is_none());
        assert!(AccountIdentity::from_subject_hash("unknown", "1111222233334444").is_none());
    }
}
