# 计价体系（Pricing）

TokenPulse 的费用计算由 `crates/dm-core/src/pricing.rs` 的定价引擎实现。本文说明 CNY 账本、价目目录、匹配与特殊计价
规则、自定义价格、汇率，以及额度消耗归因如何复用同一套计价。

## 1. 核心设计：内部 CNY 单一账本

- 采集器不计算费用。用量记录（`dm_core::Record`）只保存 token 数与模型标识，费用在每次查询时由
  `Pricer::quote` 计算，结果为 `Quote { costCny, cacheSavedCny, priceId, costEstimated, unpricedRequests }`，内部一律以人民币表示：
  - 人民币计价的价目行直接按原价计算。
  - 美元计价的价目行按 `fxRate`（USD → CNY）乘以换算系数。
- 前端展示美元时，用接口返回的 `fxRate` 把 `costCny` 换算回美元（`frontend/src/lib/format.ts` 的 `fmtMoney`）。
  服务端只输出 CNY 金额与汇率。
- 汇率与自定义价格保存在 `pricing.json`（默认位于数据目录，可由 `TOKENPULSE_PRICING` /
  `DORAMONITOR_REWRITE_PRICING` 或 `config.json` 的 `pricingFile` 指定），修改后立即失效用量查询缓存，
  所有查询按新设置重新计价，无需重扫。

## 2. 计价链路：一条记录怎么变成费用

```
采集器记录 (tool, model, modelResolved, tokens, cacheCreationShort/Long, time, credits)
   │
   ├─① 计价键
   │    modelResolved：采集时已由 pricingKeys 映射为计价键（如 qfmodel → qwen3.8-flash），
   │    否则为原始模型名
   │
   ├─② 价目行匹配（Pricer::matched_row → Catalog::find_row）
   │    对 modelResolved 的裸段（最后一个 / 之后）与全名依次试各行 patterns，首个命中即用；
   │    未命中时逐级剥离尾段重试，剥离得到的匹配视为推测
   │    → { input, cacheHit, cacheWrite, cacheWriteLong, currency, estimated, 峰谷/长上下文参数 }
   │
   ├─③ 费率分类（classify）
   │    "long" | "off" | "peak" | "std"，在自定义价格之前确定
   │
   ├─④ 自定义价格覆盖（customPrices）
   │    命中条目按分项覆盖，未填写的分项沿用第 ② 步费率
   │
   └─⑤ 成本计算（cost）
        costCny = inputOther × input
                + cacheRead × cacheHit
                + (short × cacheWrite + long × cacheWriteLong
                   + untyped × (cacheWrite + cacheWriteLong) / 2)   （缓存写入）
                + output × output                                        （每 1M tokens）
```

缓存写入优先使用记录中的 TTL 分档：`cacheCreationShort` 按短档价，`cacheCreationLong` 按长档价；
`inputCacheCreation` 中扣除两档后剩余的部分为未分类写入。仅当价目行有独立长档价且存在未分类写入时，
未分类部分才按短档价与长档价的算术平均计价，并标记 `costEstimated`。价目行没有长档价时，长档与未分类写入
都按短档价计算。`cacheWrite` 缺省的价目行按输入价计算缓存写入。

记录的 `metadata.credits > 0` 时 `costCny` 为 0，`cacheSavedCny` 也为 0；否则
`cacheSavedCny = cacheRead × (input − cacheHit)`。

### 价目行匹配规则

采用多阶段确定性解析流水线，禁止任意逐段删词或子串猜测：

1. **词法与平台路由规范化**：小写化并将空格/`_` 统一为 `-`，解包括号推理档位（如 `(High)`）、上下文标记（`[1m]` / `[200k]`）、Vertex 修订（`@20260101` / `@default`）、Bedrock 区域与厂商前缀及版本（`bedrock/us.anthropic....-v1:0`）、OpenRouter 路由后缀（`:nitro` / `:floor` / `:exacto` / `:online` 标记 `costEstimated`）、斜杠/冒号供应方前缀以及国内代理前缀（`sn-` / `sd-` / `sv-`）。
   - **免费路由隔离**：`:free` 与 `-free` 变体绝不静默继承付费目录价；若未配置独立免费条目或自定义价格，保持未定价。
2. **O(1) 规范键与显式别名直查**：优先查 `row.id`、行内显式 `aliases`（如 `gemini-neon` / `gemini-carbon` / `gemini-argon`）与 `pricingKeys` 索引；未命中时对完整候选串执行全串锚定正则匹配（要求匹配区间覆盖整个候选，杜绝子串误命中）。
3. **白名单安全修饰词剥离**：仅允许逐层剥离不改变模型档位的修饰词——合法 ISO/紧凑/4 位日期（`YYYY-MM-DD` / `YYYYMMDD` / `MMDD`）、上下文长度（`128k` / `256k` / `512k` / `1m` 及 `-internal`）、明确推理档位（`minimal` / `low` / `medium` / `high` / `xhigh`）与 `thinking` / `nothinking` / `reasoning` / `eap`。型号档位词（如 `mini` / `nano` / `lite` / `codex` / `coder` / `fast` / `pro` / `max` / `plus` / `flash`）与版本号永不剥离。
4. **未定价回退**：上述阶段均未命中时交由 `uncatalogued` 判定：点数计费记录（`credits > 0`）费用为 0 且不记未定价；若自定义价格同时填齐 `input`、`output`、`cacheHit` 三项则按 `custom:<model>` 计价；其余情况记为未定价（费用与缓存节省为 0、`priceId` 为空、`costEstimated` 为 `false`、`unpricedRequests` 累加请求数）。

**显式身份归并与筛选一致性**：仅在目录行声明了 `aliases` 的同模型异写（例如 `gemini-neon` 与 `gemini-4-neon`、`gemini-carbon` 与 `gemini-4-carbon`）会在查询聚合时归并到同一规范模型 ID，并在筛选模型时自动扩展全部历史等价写法；纯计价映射（`pricingKeys`）与共享同价的不同模型（如 `gpt-5` 与 `o3`）不会互相合并。

### 峰谷分时

带 `offPeakMultiplier` 的价目行（当前为 DeepSeek 两行）按记录时间判断：以记录时间加 8 小时后的 UTC 时间表示北京时间，
周一至周五的 09:00–11:59 与 14:00–17:59 为峰时，且不在 `holidays` 列表（当前为 2026 年中国法定节假日）中；
其余时段输入、缓存命中、缓存写入与输出价格均乘以 0.5。记录时间未知（`time <= 0`）时按峰时计价并标记估算。
自定义价格的分项在峰谷系数之后覆盖，因此自定义分项不受峰谷影响。

### 长上下文

带 `longContextThreshold` 的价目行，当单次请求的输入总量（`inputOther + inputCacheRead + inputCacheCreation`）
超过阈值时，输入、缓存命中与缓存写入价格乘以 `longContextInputMultiplier`（缺省 2），输出价格乘以
`longContextOutputMultiplier`（缺省 1.5）。整个请求按阶梯价计，不拆分。

## 3. 内置价目目录（`crates/dm-core/data/prices.json`）

价目目录是一个 JSON 文件，编译期通过 `include_str!` 嵌入 `dm-core`，共 104 行。每行字段：
`id`、`currency`（缺省 `USD`）、`input`、`output`、`cacheHit`、`cacheWrite`（可选）、`cacheWriteLong`（可选）、
`estimated`（缺省 `false`）、`patterns`，以及可选的 `offPeakMultiplier`、`longContextThreshold`、
`longContextInputMultiplier`、`longContextOutputMultiplier`。价格单位为每 1M tokens。
`catalog_entries()` 以 `CatalogEntry` 形式输出全部行，供设置页的价目表展示。

下表中「缓存写入」列为 `—` 表示该行未定义独立写入价，按输入价计算；`a / b` 表示 `cacheWrite / cacheWriteLong`。

### 3.1 Kimi（CNY）

| id | 缓存命中 | 缓存写入（5min / 1h） | 输入 | 输出 |
| --- | ---: | ---: | ---: | ---: |
| `kimi-k3.1-pro-highspeed` | 1.30 | 26.00 / 52.00 | 26.00 | 136.00 |
| `kimi-k3.1-pro` | 1.30 | 13.00 / 26.00 | 13.00 | 68.00 |
| `kimi-k3` | 2.00 | 20.00 / 40.00 | 20.00 | 100.00 |
| `kimi-k2.7-code-highspeed` | 2.60 | — | 13.00 | 54.00 |
| `kimi-k2.8-preview` | 1.30 | — | 6.50 | 27.00 |
| `kimi-k2.7-code` | 1.30 | — | 6.50 | 27.00 |
| `kimi-k2.6` | 1.10 | — | 6.50 | 27.00 |

`kimi-for-coding` 经 `pricingKeys` 映射到 `kimi-k2.7-code`，`kimi-for-coding-highspeed` 映射到 `kimi-k2.7-code-highspeed`。
K3 系列的两档写入价只有记录提供 `inputCacheCreationShort` / `inputCacheCreationLong` 时才能分别计价；
未分类的写入按两档平均并标记估算。

### 3.2 DeepSeek（CNY，峰谷分时，`offPeakMultiplier: 0.5`）

| id | 缓存命中 | 缓存写入 | 输入 | 输出 |
| --- | ---: | ---: | ---: | ---: |
| `deepseek-flash` | 0.04 | — | 2.00 | 8.00 |
| `deepseek-v4-pro` | 0.30 | — | 9.00 | 27.00 |

`deepseek-flash` 的模式同时覆盖 `deepseek-chat`、`deepseek-reasoner`、`deepseek-v4(.1)-flash` 及路由码 `dfmodel`；
`deepseek-v4-pro` 覆盖 `dmodel`。

### 3.3 Google Gemini（USD）

| id | 缓存命中 | 输入 | 输出 | 长上下文 |
| --- | ---: | ---: | ---: | --- |
| `gemini-4-carbon`（含 `gemini-carbon`） | 0.10 | 2.00 | 10.00 | — |
| `gemini-4-argon`（含 `gemini-argon`） | 0.10 | 2.00 | 10.00 | — |
| `gemini-4-neon`（含 `gemini-neon`） | 0.15 | 3.00 | 15.00 | — |
| `gemini-4-hydrogen`（含 `gemini-hydrogen`） | 0.075 | 1.50 | 7.50 | — |
| `gemini-4-helium`（含 `gemini-helium`） | 0.075 | 1.50 | 7.50 | — |
| `gemini-3.1-pro` | 0.20 | 2.00 | 12.00 | >200K：输入 ×2、输出 ×1.5 |
| `gemini-3.8-flash` | 0.075 | 0.75 | 3.75 | — |
| `gemini-3.7-flash` | 0.075 | 0.75 | 3.75 | — |
| `gemini-3.6-flash`（含 `gemini-3.5-flash`） | 0.075 | 0.75 | 3.75 | — |
| `gemini-3.5-flash-lite` | 0.03 | 0.30 | 2.50 | — |
| `gemini-3.1-flash-lite` | 0.025 | 0.25 | 1.50 | — |
| `gemini-2.5-flash-lite` | 0.01 | 0.10 | 0.40 | — |
| `gemini-3-flash` | 0.05 | 0.50 | 3.00 | — |
| `gemini-2.5-pro` | 0.125 | 1.25 | 10.00 | >200K：输入 ×2、输出 ×1.5 |
| `gemini-2.5-flash` | 0.03 | 0.30 | 2.50 | — |

Gemini 全系无独立缓存写入价；`gemini-2.5-flash` 的模式排除了含 `lite` 的名称，lite 版由上一行匹配。

### 3.4 智谱 GLM

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 币种 |
| --- | ---: | ---: | ---: | ---: | --- |
| `glm-5.4` | 2.00 | 0 | 8.00 | 28.00 | CNY |
| `glm-5.3-flashx` | 0.57 | 0 | 2.00 | 7.00 | CNY |
| `glm-5.3-flash` | 0.23 | 0 | 0.80 | 2.80 | CNY |
| `glm-5.3` | 2.00 | 0 | 8.00 | 28.00 | CNY |
| `glm-5.1` | 1.30 | 0 | 6.00 | 24.00 | CNY |
| `glm-5-turbo` | 1.20 | 0 | 5.00 | 22.00 | CNY |
| `glm-4.7-flashx` | 0.10 | 0 | 0.50 | 3.00 | CNY |
| `glm-4.7` | 0.60 | 0 | 3.00 | 14.00 | CNY |
| `glm-4.6` | 0.11 | 0 | 0.60 | 2.20 | USD |
| `glm-5.2` | 2.00 | 0 | 8.00 | 28.00 | CNY |
| `glm-5`（含 `z-ai/glm-5`） | 2.00 | 0 | 4.00 | 16.00 | CNY |

`gmodel` → `glm-5`，`gm51model` → `glm-5.2`，`gfmodel` → `glm-5.3-flash`。

### 3.5 Qwen / 阿里（USD）

| id | 缓存命中 | 缓存写入 | 输入 | 输出 |
| --- | ---: | ---: | ---: | ---: |
| `qwen4-max` | 0.075 | 1.875 | 1.50 | 4.50 |
| `qwen3.8-max-preview` | 0.25 | 2.50 | 2.00 | 6.00 |
| `qwen3.8-flash` | 0.016 | 0.20 | 0.15 | 0.47 |
| `qwen3.7-max` | 0.50 | 3.125 | 2.50 | 7.50 |
| `qwen3.7-flash` | 0.006 | 0.0375 | 0.03 | 0.13 |
| `qwen3.7-plus`（含裸 `qwen3.7`） | 0.04 | 0.50 | 0.40 | 1.60 |
| `qwen3.6-flash` | 0.04 | 0.50 | 0.25 | 1.50 |
| `qwen3.6-plus` | 0.05 | 0.625 | 0.50 | 3.00 |
| `qwen3.5-plus` | 0.02 | 0.25 | 0.40 | 2.40 |
| `qwen3-max` | 0.30 | 2.50 | 1.60 | 6.40 |
| `qwen3-coder-plus`（含裸 `qwen3-coder`） | 0.20 | 1.00 | 1.00 | 5.00 |

### 3.6 MiniMax

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 币种 |
| --- | ---: | ---: | ---: | ---: | --- |
| `minimax-m4` | 0.05 | — | 0.80 | 3.10 | USD |
| `minimax-m3.1-flash` | 0.015 | — | 0.15 | 0.60 | USD |
| `minimax-m3` | 0.42 | — | 2.10 | 8.40 | CNY |
| `minimax-m2.7-highspeed` | 0.06 | 0.375 | 0.60 | 2.40 | USD |
| `minimax-m2.7` | 0.06 | 0.375 | 0.30 | 1.20 | USD |
| `minimax-m2.5` | 0.03 | 0.375 | 0.30 | 1.20 | USD |

`mmodel` → `minimax-m3`。

### 3.7 其他厂商

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 币种 / 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| `hy4`（含 `hy4-preview`） | 0.042 | — | 0.834 | 2.501 | USD，`estimated: true` |
| `hy3`（含 `hy3-x`） | 0.035 | 0.14 | 0.14 | 0.58 | USD，`estimated: true` |
| `step-5-preview` | 0.10 | — | 1.00 | 2.70 | USD |
| `mimo-v2.6-pro` | 0.0036 | — | 0.435 | 0.87 | USD |
| `mimo-v2.6-flash` | 0.0028 | — | 0.14 | 0.28 | USD |

### 3.8 xAI Grok 与 Cursor Composer（USD）

| id | 缓存命中 | 输入 | 输出 | 长上下文 |
| --- | ---: | ---: | ---: | --- |
| `grok-4.7-fast` | 1.00 | 4.00 | 12.00 | >199,999：全部 ×1.5 |
| `grok-4.7`（含 `-xhigh` 等思考后缀） | 0.50 | 2.00 | 6.00 | >199,999：全部 ×2 |
| `grok-4.6` | 0.50 | 2.00 | 6.00 | >199,999：全部 ×2 |
| `grok-4.3` | 0.20 | 1.25 | 2.50 | >199,999：全部 ×2 |
| `grok-4.20` | 0.20 | 1.25 | 2.50 | >199,999：全部 ×2 |
| `grok-4.1-fast` | 0.05 | 0.20 | 0.50 | — |
| `grok-build-0.1` | 0.20 | 1.00 | 2.00 | >199,999：全部 ×2 |
| `composer-2.5-fast` | 0.50 | 3.00 | 15.00 | — |
| `composer-2.5` | 0.20 | 0.50 | 2.50 | — |

### 3.9 OpenAI（USD）

| id | 缓存命中 | 缓存写入（30m / 12h） | 输入 | 输出 | 长上下文 |
| --- | ---: | ---: | ---: | ---: | --- |
| `gpt-6.3-astra` | 0.40 | 10.00 / 20.00 | 8.00 | 40.00 | >272K |
| `gpt-6.2-astra` | 0.40 | 10.00 / 20.00 | 8.00 | 40.00 | >272K |
| `gpt-6.2-sol`（含裸 `gpt-6.2`） | 0.10 | 2.50 / 5.00 | 2.00 | 10.00 | >272K |
| `gpt-6.1-terra` | 0.05 | 1.25 / 2.50 | 1.00 | 5.00 | >272K |
| `gpt-6.1-sol`（含裸 `gpt-6.1`） | 0.10 | 2.50 / 5.00 | 2.00 | 10.00 | >272K |
| `gpt-6-astra` | 1.00 | 12.50 / 25.00 | 10.00 | 50.00 | >272K |
| `gpt-6-sol` | 0.20 | 2.50 / 5.00 | 2.00 | 10.00 | >272K |
| `gpt-6-luna` | 0.01 | 0.125 / 0.25 | 0.10 | 0.50 | >272K |
| `gpt-5.6-sol`（含裸 `gpt-5.6`） | 0.40 | 5.00 / 10.00 | 4.00 | 20.00 | >272K |
| `gpt-5.6-terra` | 0.20 | 2.50 / 5.00 | 2.00 | 12.00 | >272K |
| `gpt-5.6-luna` | 0.02 | 0.25 / 0.50 | 0.20 | 1.20 | >272K |
| `gpt-5.5` | 0.50 | — | 5.00 | 30.00 | >272K |
| `gpt-5.4-mini` | 0.075 | — | 0.75 | 4.50 | — |
| `gpt-5.4-nano` | 0.02 | — | 0.20 | 1.25 | — |
| `gpt-5.4` | 0.25 | — | 2.50 | 15.00 | >272K |
| `gpt-5.3-codex`（含 `gpt-5.2`） | 0.175 | — | 1.75 | 14.00 | — |
| `gpt-5-mini` | 0.025 | — | 0.25 | 2.00 | — |
| `gpt-5-nano` | 0.005 | — | 0.05 | 0.40 | — |
| `gpt-5`（含 `o3` / `o4-mini`） | 0.125 | — | 1.25 | 10.00 | — |
| `gpt-4.1-mini` | 0.10 | — | 0.40 | 1.60 | — |
| `gpt-4.1` | 0.50 | — | 2.00 | 8.00 | — |
| `gpt-4o-mini` | 0.075 | — | 0.15 | 0.60 | — |
| `gpt-4o` | 1.25 | — | 2.50 | 10.00 | — |
| `o3` | 0.50 | — | 2.00 | 8.00 | — |
| `codex-auto-review` | 0.02 | — | 0.20 | 1.20 | `estimated: true` |

Codex rollout 的 `cache_write_input_tokens` 没有 TTL 类型，非零写入按 30m 与 12h 两档平均计价并标记估算。
`gpt-5` 的模式 `o[34][-_]?mini` 同时覆盖 `o3-mini` 与 `o4-mini`。

### 3.10 Anthropic（USD）

| id | 缓存命中 | 缓存写入（5min / 1h） | 输入 | 输出 | 长上下文 |
| --- | ---: | ---: | ---: | ---: | --- |
| `claude-fable-5-2`（`fable` / `mythos`） | 0.20 | 10.00 / 16.00 | 8.00 | 40.00 | — |
| `claude-fable-5-1` | 0.25 | 12.50 / 20.00 | 10.00 | 50.00 | — |
| `claude-fable-5`（其余 `fable` / `mythos`） | 0.25 | 12.50 / 20.00 | 10.00 | 50.00 | — |
| `claude-opus-5-5` | 0.20 | 5.00 / 8.00 | 4.00 | 20.00 | — |
| `claude-opus-5`（含 `opus-4.5`–`4.9`） | 0.50 | 6.25 / 10.00 | 5.00 | 25.00 | — |
| `claude-sonnet-5-5` | 0.10 | 2.50 / 4.00 | 2.00 | 10.00 | — |
| `claude-sonnet-5` | 0.20 | 2.50 / 4.00 | 2.00 | 10.00 | — |
| `claude-haiku-5-5` | 0.01 | 0.125 / 0.20 | 0.10 | 0.50 | >100K：全部 ×5 |
| `claude-haiku-4-5` | 0.10 | 1.25 / 2.00 | 1.00 | 5.00 | — |
| `claude-3-haiku` | 0.03 | 0.30 / 0.50 | 0.25 | 1.25 | — |
| `claude-sonnet`（含 `3.5` / `3.7` / `4` / `4.5` / `4.6`） | 0.30 | 3.75 / 6.00 | 3.00 | 15.00 | — |
| `claude-opus`（含 `opus-3`） | 1.50 | 18.75 / 30.00 | 15.00 | 75.00 | — |
| `claude-3-5-haiku`（其余 `haiku`） | 0.08 | 1.00 / 1.60 | 0.80 | 4.00 | — |

特定版本行排在泛家族行之前，首个命中即用。Claude Code 采集器提供 `cacheCreationShort` / `cacheCreationLong`，
两档写入分别精确计价。

### 3.11 未定价规则

目录已移除回退价。两轮都未命中目录行且没有完整自定义价格（须同时填写 `input`、`output`、`cacheHit`）的模型，不再借用其他模型价格估算，而是记为 `unpricedRequests` 并在界面注明「未定价」（费用与缓存节省记为 0，不混入已定价费用汇总）。

## 4. 自定义价格与模型别名（`pricing.json`）

在界面「设置 → 模型定价」（`/settings?section=prices`）编辑，由 `LocalUsage::save_pricing`
（`crates/dm-server/src/usage_query.rs`）写入 `pricing.json`。文件结构对应 `PriceSettings`：

```json
{
  "fxRate": 6.67,
  "customPrices": [
    { "model": "my-proxy-model", "currency": "USD", "input": 2, "output": 10, "cacheHit": 0.2, "cacheWrite": 2.5, "cacheWriteLong": 4.0 }
  ],
  "modelAliases": { "my-proxy-model": "内部代理模型" }
}
```

- **`customPrices`**：`model` 按严格候选键匹配（不区分 ASCII 大小写），优先级依次为原始模型名 → 已解析键 → 规范化键/去路由前缀键 → 显式规范身份/命中目录 ID → 剥离安全修饰词后的键；不再进行任意子串包含匹配，避免 `gpt-5` 误覆盖 `gpt-5.4-mini` 或 `gpt-5-nano`。
  （`best_custom`）。`currency` 为 `USD`、`CNY` 或空字符串（校验允许三者，界面默认 `USD`）；仅 `USD` 价格乘以 `fxRate`，
  其余按原值使用。只覆盖已填写的分项：`input`、`output`、`cacheHit`、`cacheWrite`、`cacheWriteLong`，未填写的分项
  沿用价目行费率。命中后 `priceId` 为 `custom:<model>`。
  对于价目表外的模型，必须同时填写 `input`、`output`、`cacheHit` 三项才会按 `custom:<model>` 计价（`cacheWrite` 缺省沿用 `input`）；缺少任何一项仍记为未定价。若命中的是价目表内模型且三项都填写，则清除推测匹配带来的估算标记；价目行自身的 `estimated` 不受影响。
- **校验**：`fxRate` 须为有限数且在 (0, 1000] 内；`model` 不能为空；各项价格须为不小于 0 的有限数。
  文件以「先写 `.json.tmp` 再重命名」的方式原子写入。
- **`modelAliases`**：按原始模型名（区分大小写）精确匹配的显示名覆盖，仅在查询展示时生效，不改变存储的模型名与计价键。

## 5. 汇率（fxRate）

- 语义为 USD → CNY，默认 6.67（`FALLBACK_FX`）。`fxRate` 非有限数或不大于 0 时回退默认值；保存时上限为 1000。
- 只影响 `currency` 为 `USD` 的价目行与 USD 自定义价格；CNY 价目行的费用不随汇率变化。
- 展示币种由 `app-settings.json` 的 `currency`（`CNY` / `USD`，默认 `CNY`）决定，仅用于前端换算显示。

## 6. 额度消耗归因中的计价

额度页的区间消耗（`crates/dm-server/src/quota/consumption.rs` 的 `QuotaService::local_attribution`）复用同一套计价：

- 以 `reader.usage_span` 把查询区间收敛到实际有记录的时间范围，再调用
  `crates/dm-store/src/quota_usage.rs` 的 `stream_quota_usage`：按过滤条件流式读取用量记录，逐条用当前
  `PriceSettings` 构造 `Pricer` 计价，不做分页计数。结果按 `(device, tool, modelResolved)` 聚合为 `UsageEntry`
  （四类 token 与 `costCny`），并按查询缓存代次缓存。
- `compute_quota_consumption`（`quota/estimator.rs`）对每个账号与窗口，把时间落在区间内且属于该厂商的 `UsageEntry`
  汇总为 `usageTokens` 与 `usageCostCny`（保留 4 位小数），`attributionStatus` 为 `attributed`；
  不支持归因的账号（`SampleBucket::Named`）为 `no_attribution`，不输出用量。
- 厂商归属规则（`belongs_to_provider`）：`openai` 取 Codex 全部记录以及 omp 中模型名含 `gpt`、`codex` 或以 `o` 开头的记录；
  `kimi` 取 Kimi Code 全部记录以及模型名含 `kimi` 的记录；`antigravity` 取 Antigravity 中 Gemini 系模型记录，
  以 `bucket:3p-` 开头的窗口则取非 Gemini 系记录。

## 7. 维护指南：如何新增或更新价格

1. 编辑 `crates/dm-core/data/prices.json`：在 `rows` 中新增或修改条目，填写 `id`、`currency`、`input`、`output`、
   `cacheHit`，按需填写 `cacheWrite`、`cacheWriteLong`、`estimated` 及峰谷、长上下文参数。
2. `patterns` 为正则数组，按 `rows` 顺序取首个命中；更具体的 id（如 `-highspeed`、带版本号的写法）应排在泛匹配之前。
3. 需要让路由码有显示名或计价键时，分别在 `displays` 与 `pricingKeys` 中添加条目。
4. 若模型没有公开牌价，先映射到最接近的官方行并设置 `estimated: true`，不要发明价格。
5. 目录以 `include_str!` 在编译期嵌入，修改后需重新编译 `dm-core`；已入库记录的 `modelResolved` 不变，
   同一计价键的记录会按新价目重新计价，无需重扫。
