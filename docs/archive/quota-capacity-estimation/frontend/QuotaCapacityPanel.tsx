import { useState } from "react";
import { Button } from "../Button";
import { SingleSelect } from "../FilterDropdown";
import { IconCheck, IconClose, IconSettings } from "../Icons";
import { ProviderMark } from "../ProviderMark";
import { fmtMoney, fmtTokensCompact } from "../../lib/format";
import {
  CACHE_TARGETS,
  confidenceBadge,
  quotaPercent,
  type CapacityTarget,
  type QuotaDevice,
  type QuotaEstimationSourceConfig,
  type QuotaToolOption,
} from "../../lib/quota";
import type { MoneyDisplay } from "./quotaShared";

export function QuotaCapacityPanel({
  providerLabel,
  window,
  targets,
  money,
  devices,
  availableTools,
  savedSources,
  locked,
  deviceScope,
  scopeOptions,
  onDeviceScopeChange,
  onSaveSources,
}: {
  providerLabel: string;
  window: string;
  targets?: CapacityTarget[];
  money: MoneyDisplay;
  devices: QuotaDevice[];
  availableTools: QuotaToolOption[];
  savedSources?: QuotaEstimationSourceConfig;
  locked: boolean;
  deviceScope: string;
  scopeOptions: { value: string; label: string }[];
  onDeviceScopeChange: (scope: string) => void;
  onSaveSources: (devices: string[], tools: string[]) => Promise<boolean>;
}) {
  const formatMoney = (value: number) => fmtMoney(value, money.currency, money.fxRate);
  const maxIntervals = targets?.reduce((acc, t) => Math.max(acc, t.sampleCount), 0) ?? 0;

  const [configOpen, setConfigOpen] = useState(false);
  const [draftDevices, setDraftDevices] = useState<string[]>([]);
  const [draftTools, setDraftTools] = useState<string[]>([]);

  const hasCustomDevices = (savedSources?.devices?.length ?? 0) > 0;
  const hasCustomTools = (savedSources?.tools?.length ?? 0) > 0;
  const hasCustom = hasCustomDevices || hasCustomTools;

  const deviceLabelOf = (id: string) =>
    id === "local" ? "本机" : devices.find((d) => d.id === id)?.label ?? id;
  const toolLabelOf = (id: string) => availableTools.find((t) => t.id === id)?.label ?? id;

  const summaryText = hasCustom
    ? [
        hasCustomDevices ? `设备：${savedSources!.devices.map(deviceLabelOf).join("、")}` : "设备：全部",
        hasCustomTools ? `工具：${savedSources!.tools.map(toolLabelOf).join("、")}` : "工具：自动",
      ].join(" · ")
    : "来源：全部设备 · 自动归属工具";

  const toggleDraftDevice = (id: string) => {
    setDraftDevices((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const toggleDraftTool = (id: string) => {
    setDraftTools((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const baseline = targets?.find((item) => item.fullWindowCostCny != null) ?? targets?.[0] ?? null;
  const badge = baseline ? confidenceBadge(baseline.confidenceScore, baseline.sampleCount) : null;

  return (
    <section className="tp-qdetail-side space-y-4" aria-label="等效额度测算">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-[13px] font-semibold text-foreground">等效容量测算 · {window}</h3>
          <p className="t-micro truncate" title={summaryText}>
            {targets ? summaryText : "此账号暂未关联可归属用量，不提供等效容量测算。"}
          </p>
        </div>

        {targets ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {!hasCustomDevices && devices.length > 1 ? (
              <SingleSelect
                ariaLabel="临时切换测算设备范围"
                value={deviceScope}
                onChange={onDeviceScopeChange}
                options={scopeOptions}
                className="min-w-[128px]"
                align="right"
              />
            ) : null}
            <Button
              variant="surface"
              size="md"
              active={configOpen || hasCustom}
              aria-expanded={configOpen}
              onClick={() => {
                if (!configOpen) {
                  setDraftDevices(savedSources?.devices ?? []);
                  setDraftTools(savedSources?.tools ?? []);
                }
                setConfigOpen(!configOpen);
              }}
            >
              <IconSettings size={13} />
              <span>测算来源</span>
            </Button>
          </div>
        ) : null}
      </div>

      {targets && configOpen ? (
        <div className="space-y-3 border-y border-border/60 py-3 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-foreground">自定义「{providerLabel}」测算来源</div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                勾选共同消耗该官方额度的设备与工具，自动测算与手动校准将按此范围汇总用量。
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-label="收起测算来源设置"
              onClick={() => setConfigOpen(false)}
            >
              <IconClose size={12} />
            </Button>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-foreground">参与测算的设备（全不选表示全部）</div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                variant={draftDevices.length === 0 ? "primary" : "surface"}
                size="sm"
                disabled={locked}
                onClick={() => setDraftDevices([])}
              >
                全部设备
              </Button>
              {devices.map((dev) => {
                const selected = draftDevices.includes(dev.id);
                return (
                  <Button
                    key={dev.id}
                    variant="surface"
                    size="sm"
                    active={selected}
                    disabled={locked}
                    onClick={() => toggleDraftDevice(dev.id)}
                  >
                    {selected ? <IconCheck size={11} /> : null}
                    <span>{dev.label}</span>
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-foreground">参与测算的工具（全不选表示自动识别）</div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                variant={draftTools.length === 0 ? "primary" : "surface"}
                size="sm"
                disabled={locked}
                onClick={() => setDraftTools([])}
              >
                自动识别
              </Button>
              {availableTools.map((tool) => {
                const selected = draftTools.includes(tool.id);
                return (
                  <Button
                    key={tool.id}
                    variant="surface"
                    size="sm"
                    active={selected}
                    disabled={locked}
                    onClick={() => toggleDraftTool(tool.id)}
                  >
                    <ProviderMark tool={tool.id} label={tool.label} size={12} />
                    <span>{tool.label}</span>
                    {selected ? <IconCheck size={11} /> : null}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              variant="primary"
              size="md"
              disabled={locked}
              onClick={() => {
                void onSaveSources(draftDevices, draftTools).then((ok) => {
                  if (ok) setConfigOpen(false);
                });
              }}
            >
              保存并重算
            </Button>
            <Button
              variant="surface"
              size="md"
              disabled={locked || (draftDevices.length === 0 && draftTools.length === 0 && !hasCustom)}
              onClick={() => {
                setDraftDevices([]);
                setDraftTools([]);
                void onSaveSources([], []).then((ok) => {
                  if (ok) setConfigOpen(false);
                });
              }}
            >
              恢复默认
            </Button>
            <Button variant="ghost" size="md" onClick={() => setConfigOpen(false)}>
              收起
            </Button>
          </div>
        </div>
      ) : null}

      {targets ? (
        <>
          <dl className="grid grid-cols-3 divide-x divide-border/50">
            <div className="min-w-0 pr-3">
              <dt className="t-micro">100% 窗口等效金额</dt>
              <dd className="num mt-0.5 flex flex-wrap items-baseline gap-1">
                {baseline?.fullWindowCostCny != null ? (
                  <>
                    <span className="text-[16px] font-semibold leading-tight text-foreground">
                      {formatMoney(baseline.fullWindowCostCny)}
                    </span>
                    {baseline.lowCostCny != null && baseline.highCostCny != null ? (
                      <span className="t-micro">
                        {formatMoney(baseline.lowCostCny)}–{formatMoney(baseline.highCostCny)}
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="text-sm text-muted-foreground">—</span>
                )}
              </dd>
            </div>

            <div className="min-w-0 px-3">
              <dt className="t-micro">置信度</dt>
              <dd className="mt-1">
                {badge ? (
                  <span className={`inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium ${badge.tone}`}>
                    {badge.label}
                  </span>
                ) : (
                  <span className="text-sm text-muted-foreground">—</span>
                )}
              </dd>
            </div>

            <div className="min-w-0 pl-3">
              <dt className="t-micro">有效校准区间</dt>
              <dd className="num mt-0.5 text-[15px] font-semibold leading-tight text-foreground">
                {baseline?.sampleCount != null ? `${baseline.sampleCount} 个` : "—"}
              </dd>
            </div>
          </dl>

          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border/60 text-[11px] text-muted-foreground">
                <th scope="col" className="py-1.5 pr-2 text-left font-medium">
                  缓存命中假设
                </th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">
                  等效 Token
                </th>
                <th scope="col" className="hidden py-1.5 pl-2 text-right font-medium sm:table-cell">
                  估算区间
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/45">
              {CACHE_TARGETS.map((rate) => {
                const target = targets.find((item) => item.cacheHitRate === rate);
                const rangeText =
                  target?.low != null && target?.high != null
                    ? `${fmtTokensCompact(target.low)} – ${fmtTokensCompact(target.high)}`
                    : "样本不足";
                return (
                  <tr key={rate} className="h-9">
                    <td className="num py-1.5 pr-2 font-medium text-foreground">
                      {quotaPercent(rate * 100)}
                    </td>
                    <td className="num px-2 py-1.5 text-right font-semibold text-foreground">
                      <div>{target?.fullWindowTokens != null ? fmtTokensCompact(target.fullWindowTokens) : "—"}</div>
                      <div className="t-micro font-normal sm:hidden">{rangeText}</div>
                    </td>
                    <td className="num hidden py-1.5 pl-2 text-right text-muted-foreground sm:table-cell">
                      {rangeText}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <p className="t-micro leading-relaxed">
            {maxIntervals === 0
              ? "尚未积累到有效递增区间，保持工具使用或点击下方手动校准即可开始估算；"
              : null}
            以上按 85% / 90% / 95% / 98% 缓存命中率反推，仅作参考，不代表官方固定上限。
          </p>
        </>
      ) : null}
    </section>
  );
}
