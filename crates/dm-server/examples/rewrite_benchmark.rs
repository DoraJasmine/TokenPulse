use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use dm_collect::{Collector, SOURCES};
use dm_core::{PriceSettings, Tool};
use dm_store::{Filter, Reader, Writer};
use serde_json::{Value, json};

const TOOLS: [(Tool, &str); 2] = [(Tool::Codex, "codex"), (Tool::KimiCode, "kimi")];

struct Ledger {
    writer: Writer,
    reader: Reader,
    collectors: Vec<Collector>,
}

impl Ledger {
    fn open(root: &Path) -> Result<(Self, usize)> {
        let (writer, reader) = Writer::open(&root.join("rewrite"))?;
        let mut restored = 0;
        let mut collectors = Vec::with_capacity(TOOLS.len());
        for (tool, directory) in TOOLS {
            let source = SOURCES
                .iter()
                .find(|source| source.tool == tool)
                .context("fixture source is not registered")?;
            let mut collector = Collector::new(source, root.join(directory));
            if let Some(checkpoint) = writer.load_checkpoint(tool)? {
                restored += checkpoint.files.len();
                collector.restore_checkpoint(checkpoint)?;
            }
            collectors.push(collector);
        }
        Ok((
            Self {
                writer,
                reader,
                collectors,
            },
            restored,
        ))
    }

    fn scan(&mut self) -> Result<(usize, usize, Duration)> {
        let mut parsed = 0;
        let mut batches = 0;
        let mut commit = Duration::ZERO;
        let results: Vec<_> = std::thread::scope(|scope| {
            let handles: Vec<_> = self
                .collectors
                .iter_mut()
                .enumerate()
                .map(|(index, collector)| scope.spawn(move || (index, collector.scan_delta())))
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().expect("benchmark scanner thread"))
                .collect()
        });
        for (index, result) in results {
            if let Some(delta) = result? {
                parsed += delta.actions.len();
                batches += 1;
                let start = Instant::now();
                let outcome = self.writer.apply_delta(&delta)?;
                self.collectors[index].commit();
                if !outcome.rescan_paths.is_empty() {
                    if let Some(followup) =
                        self.collectors[index].force_rescan_paths_delta(&outcome.rescan_paths)?
                    {
                        self.writer.apply_delta(&followup)?;
                        self.collectors[index].commit();
                    }
                }
                commit += start.elapsed();
            }
        }
        Ok((parsed, batches, commit))
    }
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1_000.0
}

fn timed_queries(
    reader: &Reader,
    filter: &Filter,
    pricing: &PriceSettings,
    samples: u32,
) -> Result<Vec<f64>> {
    for _ in 0..3 {
        std::hint::black_box(reader.usage(filter, pricing)?);
    }
    (0..samples)
        .map(|_| {
            let start = Instant::now();
            std::hint::black_box(reader.usage(filter, pricing)?);
            Ok(milliseconds(start.elapsed()))
        })
        .collect()
}

fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let fixture = PathBuf::from(args.next().context("expected fixture directory")?);
    let args = args
        .map(|arg| {
            arg.into_string()
                .map_err(|_| anyhow::anyhow!("invalid benchmark argument"))
        })
        .collect::<Result<Vec<_>>>()?;
    let [start, end, to, samples] = args.as_slice() else {
        bail!("expected start day, end day, end-exclusive millisecond, and sample count");
    };
    let repeated = Filter {
        start: Some(start.clone()),
        end: Some(end.clone()),
        ..Filter::default()
    };
    let bounded = Filter {
        start: Some(start.clone()),
        end: Some(end.clone()),
        to: Some(to.parse()?),
        ..Filter::default()
    };
    let samples = samples.parse()?;
    let pricing: PriceSettings = serde_json::from_value(json!({ "fxRate": 7.1 }))?;
    let mut ledger = None;
    let stdout = io::stdout();
    for input in io::stdin().lock().lines() {
        let value: Value = match input?.as_str() {
            "scan" => {
                let start = Instant::now();
                let mut cache_hits = 0;
                if ledger.is_none() {
                    let (fresh, restored) = Ledger::open(&fixture)?;
                    ledger = Some(fresh);
                    cache_hits = restored;
                }
                let opened = ledger.as_mut().context("ledger should be open")?;
                let scan_start = Instant::now();
                let (parsed, rescanned, commit) = opened.scan()?;
                let done = Instant::now();
                json!({
                    "elapsedMs": milliseconds(done.duration_since(start)),
                    "openMs": milliseconds(scan_start.duration_since(start)),
                    "scanMs": milliseconds(done.duration_since(scan_start).saturating_sub(commit)),
                    "commitMs": milliseconds(commit),
                    "parsed": parsed, "cacheHits": cache_hits, "rescanned": rescanned
                })
            }
            "totals" => {
                let opened = ledger.as_ref().context("scan before reading totals")?;
                let usage = opened.reader.usage(&bounded, &pricing)?;
                ensure!(
                    usage.totals.requests > 0,
                    "the fixture must contain observable usage"
                );
                serde_json::to_value(usage.totals)?
            }
            "queries" => {
                let opened = ledger.as_ref().context("scan before measuring queries")?;
                let uncached = timed_queries(&opened.reader, &bounded, &pricing, samples)?;
                let repeated = timed_queries(&opened.reader, &repeated, &pricing, samples)?;
                json!({ "uncached": uncached, "repeated": repeated, "resultCacheHits": 0 })
            }
            other => bail!("unknown benchmark command: {other}"),
        };
        let mut output = stdout.lock();
        serde_json::to_writer(&mut output, &value)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}
