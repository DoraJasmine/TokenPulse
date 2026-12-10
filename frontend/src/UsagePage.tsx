import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Table } from "@/components/ui/table";
import { Select } from "./components/ui/select";

type Totals = { requests: number; totalTokens: number; costCny: number };
type Source = { id: string; label: string; status: string };
type Summary = {
  totals: Totals;
  daily: (Totals & { date: string })[];
  tools: (Totals & { tool: string; label: string })[];
  models: { model: string }[];
};
type Requests = {
  rows: (Totals & {
    time: number;
    tool: string;
    modelDisplay: string;
    workspaceName: string;
    costEstimated: boolean;
  })[];
  total: number;
  offset: number;
  limit: number;
};
type Usage = {
  meta: { readOnly: boolean; tools: Source[] };
  summary: Summary;
  requests: Requests;
};

const count = new Intl.NumberFormat("zh-CN");
const price = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", maximumFractionDigits: 6 });
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });
const pageSize = 20;

async function load<T>(api: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(api, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

export function UsagePage({ revision }: { revision: string }) {
  const [tool, setTool] = useState("all");
  const [model, setModel] = useState("all");
  const [range, setRange] = useState("30d");
  const [offset, setOffset] = useState(0);
  const [models, setModels] = useState<Summary["models"]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ range });
    if (tool !== "all") params.set("tool", tool);
    if (model !== "all") params.set("model", model);
    const page = new URLSearchParams(params);
    page.set("offset", String(offset));
    page.set("limit", String(pageSize));

    async function refresh() {
      try {
        const [meta, summary, requests] = await Promise.all([
          load<Usage["meta"]>("/api/usage/meta", signal),
          load<Summary>(`/api/usage/query?${params}`, signal),
          load<Requests>(`/api/usage/records?${page}`, signal),
        ]);
        if (signal.aborted) return;
        if (offset >= requests.total && offset > 0) {
          setOffset(Math.max(0, Math.floor((requests.total - 1) / pageSize) * pageSize));
          return;
        }
        if (model === "all") setModels(summary.models);
        setUsage({ meta, summary, requests });
        setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }

    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [tool, model, range, offset, revision]);

  const tools = usage?.meta.tools ?? [];
  const failures = tools.filter((source) => source.status === "error");
  const totals = usage?.summary.totals;

  return (
    <section aria-labelledby="usage-title">
      <h2 id="usage-title">本地用量</h2>
      <div className="usage-controls">
        <Select label="时间" value={range} onValueChange={(value) => {
          setRange(value);
          setOffset(0);
        }}>
          {[
            ["today", "今天"], ["7d", "最近 7 天"], ["30d", "最近 30 天"],
            ["90d", "最近 90 天"], ["all", "全部历史"],
          ].map(([value, label]) => <Select.Item key={value} value={value}>{label}</Select.Item>)}
        </Select>
        <Select label="工具" value={tool} onValueChange={(value) => {
          setTool(value);
          setModel("all");
          setOffset(0);
        }}>
          <Select.Item value="all">全部工具</Select.Item>
          {tools.map(({ id, label }) => <Select.Item key={id} value={id}>{label}</Select.Item>)}
        </Select>
        <Select label="模型" value={model} onValueChange={(value) => {
          setModel(value);
          setOffset(0);
        }}>
          <Select.Item value="all">全部模型</Select.Item>
          {models.map(({ model }) => <Select.Item key={model} value={model}>{model}</Select.Item>)}
        </Select>
      </div>
      {failed && <p role="alert">用量读取失败，稍后会重试。</p>}
      {failures.length > 0 && (
        <p role="status">{failures.map(({ label }) => label).join("、")}采集异常，显示上次成功入库的记录。</p>
      )}
      {usage?.meta.readOnly && <p role="status">正在查看旧版数据库的只读用量。</p>}
      {!usage && !failed && <p role="status">正在读取用量</p>}
      {usage && totals && <>
        <dl className="usage-totals">
          <dt>请求</dt><dd>{count.format(totals.requests)}</dd>
          <dt>Token</dt><dd>{count.format(totals.totalTokens)}</dd>
          <dt>费用</dt><dd>{price.format(totals.costCny)}</dd>
        </dl>
        <UsageTable title="按工具" heading="工具"
          rows={usage.summary.tools.map((item) => ({ ...item, key: item.tool }))} />
        <UsageTable title="每日用量" heading="日期"
          rows={usage.summary.daily.map((item) => ({ ...item, key: item.date, label: item.date }))} />
        <h3>请求明细</h3>
        {usage.requests.rows.length ? (
          <Table className="usage-table">
            <thead><tr>
              <th scope="col">时间</th><th scope="col">工具</th><th scope="col">模型</th>
              <th scope="col">工作区</th><th scope="col">Token</th><th scope="col">费用</th>
            </tr></thead>
            <tbody>
              {usage.requests.rows.map((row, index) => (
                <tr key={usage.requests.offset + index}>
                  <td>{row.time > 0 ? date.format(row.time) : "—"}</td>
                  <td>{tools.find(({ id }) => id === row.tool)?.label ?? row.tool}</td>
                  <td>{row.modelDisplay}</td><td>{row.workspaceName}</td>
                  <td>{count.format(row.totalTokens)}</td>
                  <td>{row.costEstimated ? "约 " : ""}{price.format(row.costCny)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : <p>筛选范围内没有请求。</p>}
        {usage.requests.total > pageSize && (
          <div className="usage-controls">
            <Button type="button" variant="outline" size="sm" disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}>上一页</Button>
            <span>{usage.requests.offset + 1}–{usage.requests.offset + usage.requests.rows.length} / {count.format(usage.requests.total)}</span>
            <Button type="button" variant="outline" size="sm" disabled={offset + pageSize >= usage.requests.total}
              onClick={() => setOffset(offset + pageSize)}>下一页</Button>
          </div>
        )}
      </>}
    </section>
  );
}

type TableProps = { title: string; heading: string; rows: (Totals & { key: string; label: string })[] };

function UsageTable({ title, heading, rows }: TableProps) {
  if (!rows.length) return null;
  return (
    <Table className="usage-table">
      <caption>{title}</caption>
      <thead><tr>
        <th scope="col">{heading}</th>
        <th scope="col">请求</th><th scope="col">Token</th><th scope="col">费用</th>
      </tr></thead>
      <tbody>
        {rows.map(({ key, label, requests, totalTokens, costCny }) => (
          <tr key={key}>
            <th scope="row">{label}</th><td>{count.format(requests)}</td>
            <td>{count.format(totalTokens)}</td><td>{price.format(costCny)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
