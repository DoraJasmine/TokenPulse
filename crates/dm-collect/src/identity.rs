use dm_core::{Record, model_display, model_pricing_key};

pub(super) fn apply(record: &mut Record, provider: Option<&str>) {
    let model = record.model.trim();
    if model.is_empty() || model.eq_ignore_ascii_case("unknown") {
        if record.model_display != "unknown" {
            "unknown".clone_into(&mut record.model_display);
        }
    } else {
        record.model_display = model_display(model);
        if let Some(key) = model_pricing_key(model) {
            key.clone_into(&mut record.model_resolved);
        }
    }
    record.metadata.model_provider = provider.map(|provider| provider.trim().to_owned());
}
