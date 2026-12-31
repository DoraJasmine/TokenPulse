export type Currency = "CNY" | "USD";
export type MetricMode = "tokens" | "cost";
export type TrendMetricMode = MetricMode | "speed" | "ttft" | "cache";
export type RangePreset = "today" | "24h" | "7d" | "14d" | "30d" | "all" | "custom";
export type AppTab = "usage" | "quota" | "sessions" | "extensions" | "settings";
export type ThemeMode = "dark" | "light" | "system";
export type EventConnectionState = "connecting" | "connected" | "reconnecting";

export interface HealthResponse {
  ok: boolean;
  mode: string;
  pid: number;
}

export interface ToolSourceMeta {
  id: string;
  tool: string;
  label: string;
  status: "ready" | "unavailable" | "error" | "pending" | "read-only" | string;
  sessions?: number;
}

export interface DeviceOptionMeta {
  id: string;
  label: string;
  kind?: "local" | "wsl" | "peer";
  available?: boolean;
  coveredSources?: string[];
}

export interface UsageMeta {
  storeEnabled: boolean;
  readOnly: boolean;
  scannedAt: string | null;
  revision: string;
  fxRate: number;
  hiddenTools?: string[];
  sessions: {
    total: number;
    byTool: Record<string, number>;
  };
  tools: ToolSourceMeta[];
  devices: DeviceOptionMeta[];
}

export interface Totals {
  requests: number;
  totalTokens: number;
  credits: number;
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
  costCny: number;
  cost: number;
  cacheSavedCny?: number;
  unpricedRequests?: number;
  cacheHitRate?: number;
  avgSpeed?: number | null;
  avgTtftMs?: number | null;
  avgTtftApprox?: boolean;
  ttftSampleCount?: number;
}

export interface DailyRow extends Totals {
  date: string;
}

export interface ToolRow extends Totals {
  tool: string;
  label: string;
}

export interface ModelRow extends Totals {
  model: string;
  modelDisplay?: string;
  tools?: string[];
}

export interface WorkspaceRow extends Totals {
  workspaceKey: string;
  workspaceName: string;
  devices?: string[];
  tools?: string[];
  resolvedKey?: string | null;
}

export interface QuantileBucket {
  avg: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  n: number;
}

export interface CacheBucket {
  rate: number;
  read: number;
  write: number;
  other: number;
}

export interface SeriesPerfData {
  speed: {
    avg: number | null;
    p50: number | null;
    p95: number | null;
    count: number;
    buckets: (QuantileBucket | null)[];
  };
  ttft: {
    avg: number | null;
    p50: number | null;
    p95: number | null;
    count: number;
    buckets: (QuantileBucket | null)[];
  };
  cache: {
    rate: number | null;
    read: number;
    write: number;
    other: number;
    buckets: (CacheBucket | null)[];
  };
}

export interface SeriesItem {
  key: string;
  label: string;
  values: number[];
  valuesCost: number[];
  valuesSpeed?: (number | null)[];
  valuesTtft?: (number | null)[];
  valuesCache?: (number | null)[];
  perf?: SeriesPerfData;
}

export interface DailySeriesBundle {
  dates: string[];
  series: SeriesItem[];
}

export interface HourlySeriesBundle {
  labels: string[];
  series: SeriesItem[];
}

export interface ToolEventCount {
  name: string;
  count: number;
}

export interface TrendBundle {
  granularity: string;
  bucketMs: number;
  labels: string[];
  rawDates?: string[];
  bucketStarts?: number[];
  begunHours?: number;
  hourAverage?: number[];
  hourAverageCost?: number[];
  hourBaselineDays?: number;
  byTool: SeriesItem[];
  byModel: SeriesItem[];
}

export interface UsageCoverage {
  status: "complete" | "partial_requests" | "aggregate_only" | "unavailable";
  peerTotalTokens: number;
  peerTimedTokens: number;
  aggregateOnlyTokens: number;
  hasUnknownCost: boolean;
  peerGeneration: number;
}

export interface UsageQueryResponse {
  totals: Totals;
  previousTotals?: Totals;
  compareMode?: "sameTime" | "period" | string;
  compareUntil?: string;
  recentDaily?: DailyRow[];
  daily: DailyRow[];
  tools: ToolRow[];
  models: ModelRow[];
  workspaces: WorkspaceRow[];
  dailyByTool?: DailySeriesBundle;
  dailyByModel?: DailySeriesBundle;
  hourlyByTool?: HourlySeriesBundle;
  peerHourlyLimited?: boolean;
  coverage?: UsageCoverage;
  trend?: TrendBundle;
  perfTrend?: TrendBundle;
  sessions?: {
    total: number;
    byTool: Record<string, number>;
    includesPeers?: boolean;
  };
  toolEvents?: {
    total: number;
    byName: ToolEventCount[];
  };
}

export interface PricedRequestRecord {
  tool: string;
  time: number;
  day: string;
  model: string;
  modelDisplay: string;
  modelResolved: string;
  workspaceKey: string;
  workspaceName: string;
  session: string | null;
  nativeId: string | null;
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
  cacheCreationShort: number | null;
  cacheCreationLong: number | null;
  requests: number;
  totalTokens: number;
  device?: string | null;
  modelProvider?: string | null;
  reasoningEffort?: string | null;
  latencyMs?: number | null;
  firstTokenMs?: number | null;
  durationMs?: number | null;
  latencyApprox?: boolean;
  ttftApprox?: boolean;
  credits: number;
  estimatedRequests?: number;
  sourceCostEstimated?: boolean;
  costCny: number;
  priceId: string;
  costEstimated: boolean;
  unpricedRequests?: number;
  [extraKey: string]: unknown;
}

export interface RecordsPageResponse {
  rows: PricedRequestRecord[];
  total: number;
  limit: number;
  offset?: number;
  nextCursor?: string | null;
}

export interface UsageFilterParams {
  range: RangePreset;
  start?: string;
  end?: string;
  from?: number;
  to?: number;
  day?: string;
  tool?: string;
  model?: string;
  workspace?: string;
  device?: string;
  session?: string;
  sessionScope?: string;
  prev?: boolean;
}

export interface SessionListItem {
  tool: string;
  toolLabel: string;
  sessionId: string;
  sessionScope?: string;
  kimiWorkspaceId?: string | null;
  isLocal?: boolean;
  device?: string;
  deviceLabel?: string;
  peerDevice?: string;
  workspaceKey: string;
  workspaceName: string;
  title: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  archived: boolean;
  requests: number;
  totalTokens: number;
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
  cacheHitRate: number;
  costCny: number;
  unpricedRequests?: number;
  primaryModel: string | null;
  parentSessionId?: string | null;
  parentTitle?: string | null;
  parentTool?: string | null;
  sessionOrigin?: string | null;
  threadSource?: string | null;
  subsessionCount?: number;
  hostLinked?: boolean;
  hostOnly?: boolean;
  hostSessionId?: string | null;
  takeoverLinked?: boolean;
}

export interface SessionListResponse {
  items: SessionListItem[];
  total: number;
  toolCounts?: Record<string, number>;
  toolLabels?: Record<string, string>;
  limit: number;
  offset: number;
}

export interface CustomPrice {
  model: string;
  currency: "USD" | "CNY" | string;
  input?: number | null;
  output?: number | null;
  cacheHit?: number | null;
  cacheWrite?: number | null;
  cacheWriteLong?: number | null;
}

export interface CatalogEntry {
  id: string;
  currency: string;
  input: number;
  output: number;
  cacheHit: number;
  cacheWrite: number | null;
  cacheWriteLong: number | null;
  estimated: boolean;
}

export interface SourceRootInfo {
  id: string;
  label: string;
  overrideEnv: string;
  roots: string[];
  installed?: boolean;
}

export interface WslDistroInfo {
  name: string;
  reachable: boolean;
  readableHomes: string[];
  coveredByPeer?: string | null;
  coveredByPeerLabel?: string | null;
  coveredTools?: string[];
}

export interface WslDistrosResponse {
  supported: boolean;
  includeWsl: boolean;
  skipSyncedDistros?: boolean;
  selectedDistros: string[];
  distros: WslDistroInfo[];
}

export interface AppSettingsRedacted {
  currency: "CNY" | "USD" | string;
  scanIntervalSec: number;
  includeWsl: boolean;
  skipSyncedDistros?: boolean;
  wslDistros: string[];
  hiddenTools: string[];
  hiddenQuotaCards: string[];
  hiddenHistoricalQuotaCards?: string[];
  /** Providers whose quota is hidden. Sampling and sharing continue. */
  hiddenQuotaTools?: string[];
  workspaceAliases: Record<string, string>;
  hasKimiApiKey: boolean;
  kimiQuotaAccounts: { accountKey: string; label: string; hasApiKey: boolean }[];
  aliyunQuota?: {
    configured: boolean;
    label: string;
    accessKeyIdMasked: string;
    hasAccessKeySecret: boolean;
  };
  codexQuotaOauth: boolean;
  enableAgyCliQuota?: boolean;
}

export interface AppSettingsPatchPayload {
  currency?: string;
  scanIntervalSec?: number;
  includeWsl?: boolean;
  skipSyncedDistros?: boolean;
  wslDistros?: string[];
  hiddenTools?: string[];
  hiddenQuotaCards?: string[];
  hiddenHistoricalQuotaCards?: string[];
  hiddenQuotaTools?: string[];
  workspaceAliases?: Record<string, string>;
  kimiApiKey?: string;
  clearKimiApiKey?: boolean;
  kimiQuotaAccount?: { accountKey: string; label: string; apiKey?: string };
  removeKimiQuotaAccount?: string;
  aliyunQuota?: {
    label?: string;
    accessKeyId?: string;
    accessKeySecret?: string;
  };
  clearAliyunQuota?: boolean;
  codexQuotaOauth?: boolean;
  enableAgyCliQuota?: boolean;
}

export interface SettingsResponse {
  dataDir: string;
  pricingFile: string | null;
  readOnly: boolean;
  includeWsl: boolean;
  skipSyncedDistros?: boolean;
  wslDistros?: string[];
  scanIntervalSec?: number;
  fxRate: number;
  customPrices: CustomPrice[];
  modelAliases: Record<string, string>;
  hiddenTools: string[];
  workspaceAliases: Record<string, string>;
  app?: AppSettingsRedacted;
  catalog: CatalogEntry[];
  sources: SourceRootInfo[];
}

export interface SavePricingPayload {
  fxRate: number;
  customPrices: CustomPrice[];
  modelAliases: Record<string, string>;
}

export interface PreviewMessage {
  index?: number;
  role: "user" | "assistant" | string;
  time: number;
  text: string;
}

export interface SessionPreviewResponse {
  available: boolean;
  tool: string;
  sessionId: string;
  sourcePath: string | null;
  sourceKind?: "native" | "desktop_host" | string | null;
  totalMessages?: number;
  startIndex?: number;
  hasMoreBefore?: boolean;
  messageCount: number;
  truncated: boolean;
  resumeCommand?: string | null;
  messages: PreviewMessage[];
  reason: string | null;
}

export interface ToolExtensionCapabilities {
  id: string;
  label: string;
  mcpWritable: boolean;
  mcpFormat: "json" | "toml" | string;
  mcpTransports: string[];
  mcpConfigPath: string;
  skillsWritable: boolean;
  skillsDir: string;
  installed: boolean;
}

export interface McpServerEntry {
  tool: string;
  toolLabel: string;
  name: string;
  scope?: "global" | "project" | string;
  projectPath?: string | null;
  transport: string;
  target: string;
  args: string[];
  envKeys: string[];
  headerKeys?: string[];
  disabled: boolean;
  writable?: boolean;
  sourceFile: string;
  device?: string;
  deviceLabel?: string;
}

export interface McpHealthResult {
  ok: boolean;
  verified: boolean;
  transport: string;
  latencyMs: number;
  serverName: string | null;
  serverVersion: string | null;
  toolCount: number | null;
  httpStatus: number | null;
  detail: string;
}

export interface SkillEntry {
  tool: string;
  toolLabel: string;
  dirName?: string;
  name: string;
  description: string | null;
  scope?: "global" | "project" | "plugin" | string;
  projectPath?: string | null;
  groupName?: string | null;
  kind?: "skill" | "command" | "plugin" | "nested" | string;
  readOnly?: boolean;
  path: string;
  device?: string;
  deviceLabel?: string;
}

export interface ExtensionDeviceOption {
  id: string;
  label: string;
  source: "local" | "remote-node" | "manifest" | "wsl" | string;
  device: string;
  readOnly: boolean;
}

export interface SkillDetail {
  tool: string;
  dirName: string;
  name: string;
  description: string | null;
  readOnly: boolean;
  content: string;
  path: string;
}

export interface ExtensionsInventory {
  mcpServers: McpServerEntry[];
  skills: SkillEntry[];
  tools?: ToolExtensionCapabilities[];
  authorizedProjects?: string[];
}
