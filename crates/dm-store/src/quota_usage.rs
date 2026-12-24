//! Narrow, streaming usage reads for official quota attribution.

use anyhow::Result;
use dm_core::{PriceSettings, Pricer, Record};
use rusqlite::{OptionalExtension, params, params_from_iter};

use super::{Filter, Reader, record};

impl Reader {
    /// Pin moving range boundaries to actual observations without rounding time.
    /// A cache hit is valid only within the same usage/pricing generation.
    ///
    /// # Errors
    /// Returns a database error if either indexed lookup fails.
    pub fn usage_span(&self, from: i64, to: i64) -> Result<Option<(i64, i64)>> {
        if !self.has_time_index {
            return Ok(Some((from, to)));
        }
        let connection = self.connection()?;
        let bound = |order: &str| {
            connection.prepare_cached(&format!(
                "SELECT time FROM usage_records WHERE time BETWEEN ?1 AND ?2 ORDER BY time {order} LIMIT 1"
            ))?.query_row(params![from, to], |row| row.get::<_, i64>(0)).optional()
        };
        let Some(first) = bound("ASC")? else {
            return Ok(None);
        };
        Ok(bound("DESC")?.map(|last| (first, last)))
    }

    /// Price each matching record before grouping, preserving long-context rates,
    /// credits and overrides. No counting, pagination or request metadata parsing.
    ///
    /// # Errors
    /// Returns an error if the usage projection cannot be read.
    pub fn stream_quota_usage(
        &self,
        filter: &Filter,
        settings: &PriceSettings,
        mut visit: impl FnMut(Record, f64),
    ) -> Result<()> {
        if filter.empty {
            return Ok(());
        }
        let connection = self.connection()?;
        let (clause, values) = filter.sql(
            "model_resolved",
            self.has_device,
            self.has_session_identity,
            self.has_tool_instance,
        );
        let credits = if self.has_credits { "credits" } else { "0.0" };
        let device = if self.has_device { "device" } else { "NULL" };
        let model_provider = if self.has_device {
            "model_provider"
        } else {
            "NULL"
        };
        let tool_instance = if self.has_tool_instance {
            "COALESCE(tool_instance, '')"
        } else {
            "''"
        };
        let mut statement = connection.prepare_cached(&format!(
            "SELECT tool, time, '', model, '', model_resolved, '', '', NULL, NULL,
                    i, o, cr, cc, cs, cl, req, rate_key, {credits}, {device}, {model_provider}, {tool_instance}
             FROM usage_records {clause}"
        ))?;
        let mut rows = statement.query(params_from_iter(values))?;
        let mut pricer = Pricer::new(settings);
        while let Some(row) = rows.next()? {
            let mut item = record(row)?;
            item.metadata.credits = row.get(18)?;
            item.metadata.device = row.get(19)?;
            item.metadata.model_provider = row.get(20)?;
            let instance: String = row.get(21)?;
            if !instance.is_empty() {
                item.metadata.tool_instance = Some(instance);
            }
            let cost = pricer.quote(&item).cost_cny;
            visit(item, cost);
        }
        Ok(())
    }
}
