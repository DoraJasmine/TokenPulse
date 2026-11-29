#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BackendOwnership {
    Owned,
    Attached,
}

pub fn compatible_health(product: &str, api_version: u64) -> bool {
    product == "doramonitor" && api_version == 1
}

pub fn retry_delay_ms(failures: u32) -> Option<u64> {
    match failures {
        0 => Some(1_000),
        1 => Some(2_000),
        2 => Some(5_000),
        3 => Some(10_000),
        4 => Some(30_000),
        _ => None,
    }
}

pub fn may_stop_backend(ownership: BackendOwnership) -> bool {
    ownership == BackendOwnership::Owned
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_requires_our_product_and_compatible_api() {
        assert!(compatible_health("doramonitor", 1));
        assert!(!compatible_health("other", 1));
        assert!(!compatible_health("doramonitor", 2));
    }

    #[test]
    fn retries_back_off_and_stop_after_budget() {
        assert_eq!(retry_delay_ms(0), Some(1_000));
        assert_eq!(retry_delay_ms(2), Some(5_000));
        assert_eq!(retry_delay_ms(4), Some(30_000));
        assert_eq!(retry_delay_ms(5), None);
    }

    #[test]
    fn attached_backend_is_never_stopped_by_desktop() {
        assert!(may_stop_backend(BackendOwnership::Owned));
        assert!(!may_stop_backend(BackendOwnership::Attached));
    }
}
