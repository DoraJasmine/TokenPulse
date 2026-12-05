# 计价体系（Pricing）

DoraMonitor 的费用估算全部由 `src/pricing.js` 实现。本文说明计价的设计原则、
全部内置价目表、特殊计价规则（峰谷、节假日、长上下文、缓存写入）、自定义价格、
汇率处理，以及"一条用量记录如何变成一个费用数字"的完整链路。

## 1. 核心设计：内部 CNY 单一账本

- 所有费用在**内部一律以人民币记账**（字段 `costCny`）：
  - 人民币计价厂商（Kimi、DeepSeek、智谱、MiniMax M3）：直接用官方 CNY 价。
  - 美元计价厂商（OpenAI、Anthropic、Qwen、MiniMax M2.7、hy3 等）：入账时按
    `fxRate`（默认 6.67，2026-10 市场中间价；随市场浮动，可在界面改）**一次性**换算成 CNY。
- 展示层选择美元时，再把 CNY **除回** `fxRate`（`toDisplay`）。
- **换算只发生一次**：聚合缓存里的成本值永远保持 CNY，币种转换只发生在 API
  输出层（`displayCost` / `displayCosts`），改币种不会重扫、也不会累积误差。

不变式（有测试守护）：改变 `fxRate` 时，Kimi / DeepSeek / 智谱等 CNY 模型的费用
完全不变；只有美元厂商的费用随汇率变化。

## 2. 计价链路：一条记录怎么变成费用

```
wire 记录 (model="kimi-code/kimi-for-coding", usage={...})
   │
   ├─① 模型身份解析
   │    kimi-code:  model-map.js（config.toml 别名/env）→ 裸 id
   │    qoder/dsh:  model-identity.js（路由码 → pricingKey）
   │    → 得到计价键，如 "kimi-k2.7-code"
   │
   ├─② 官方价匹配 matchPrice()
   │    八张价目表顺序遍历，正则匹配裸 id / 全名，首个命中即用
   │    → { input, cacheHit, cacheWrite, cacheWriteLong, output, estimated, ... }
   │
   ├─③ 自定义价匹配 matchCustomPrice()
   │    settings.customPrices 命中则整体覆盖（缺省分项沿用官方价）
   │
   └─④ 成本计算 costForUsage()
        cost = inputOther×input + cacheRead×cacheHit
             + shortWrite×cacheWrite + longWrite×cacheWriteLong
             + untypedWrite×(cacheWrite + cacheWriteLong) / 2
             + output×output   （每 1M tokens）
        → costCny 入账
```

缓存写入优先使用原始记录中的 TTL 分类：`inputCacheCreationShort` 为短档（Kimi/Claude 5min、OpenAI 30m），`inputCacheCreationLong` 为长档（Kimi/Claude 1h、OpenAI 12h）。只有无法分类的写入 Token 才按两档**简单算术平均**估算，并标记 `costEstimated: true`；已知分类部分不做平均。单档模型始终使用该档价格，官方未单列写入价的模型回退普通输入价，明确 `cacheWrite: 0` 的模型按免费计。

匹配细节：

- 匹配对象是**裸模型段**（`provider/model` 取 `/` 后段）与全名各试一次。
- 表的**顺序即优先级**（首个命中即用）——这就是为什么 `kimi-k3.1-pro-highspeed`
  必须排在 `kimi-k3.1-pro` 之前、后者必须排在 `kimi-k3` 之前：泛匹配正则会
  子串命中更长 id。
- 未命中任何表 → 回退 `FALLBACK_PRICE`（按 Kimi K2.6 标价，`estimated: true`，
  界面显示「估算」）。

## 3. 内置价目表（官方价，单位：每 1M tokens）

缓存写入列的 `—` 表示官方未单列该价格，不代表免费。费用估算中，未单列且按普通输入计费的缓存相关 Token 仍按输入价计算；官方明确免费时才为 0。

### 3.1 Kimi 中国区（`KIMI_PRICES`，CNY）

来源：<https://platform.kimi.com/docs/pricing/chat>

| id | 缓存命中 | 缓存写入(5min / 1h) | 输入 | 输出 | 上下文 | 备注 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `kimi-k3.1-pro-highspeed` | 1.30 | 26.00 / 52.00 | 26.00 | 136.00 | 1,048,576 | 高速版 = 标准版 2 倍价 |
| `kimi-k3.1-pro` | 1.30 | 13.00 / 26.00 | 13.00 | 68.00 | 1,048,576 | 2026-10-24 官方挂牌 |
| `kimi-k3` | 2.00 | 20.00 / 40.00 | 20.00 | 100.00 | 1,048,576 | wire 无 TTL 字段，非零写入按两档平均估算 |
| `kimi-k2.7-code-highspeed` | 2.60 | — | 13.00 | 54.00 | 262,144 | 高速版；不支持独立 Cache Write |
| `kimi-k2.8-preview` | 1.30 | — | 6.50 | 27.00 | 1,048,576 | 兼容 `K2.8-Preview-256k` / `K2.8 Preview 512k`，与 Coding Plan 同一费率 |
| `kimi-k2.7-code` | 1.30 | — | 6.50 | 27.00 | 262,144 | 不支持独立 Cache Write；**`kimi-for-coding`（Coding Plan）按此计价**；K2 系列 2026-12 底下线 |
| `kimi-k2.6` | 1.10 | — | 6.50 | 27.00 | 262,144 | 不支持独立 Cache Write |

K3 系列官方缓存写入分 5min 与 1h 两档，1h 为 5min 的 2 倍。当前 Kimi Code wire.jsonl 只有
`inputOther`、`output`、`inputCacheRead`、`inputCacheCreation` 四个字段，没有 TTL 类型；本机 3,720 条记录
的 `inputCacheCreation` 也全部为 0，所以界面“缓存创建 0”是原始数据如此，不是聚合丢失。若以后出现
非零写入，因无法区分 TTL，只能按两档简单平均并标记估算。
K2.7 与 K2.6 不支持独立 Cache Write，详见[官方上下文缓存说明](https://platform.kimi.com/docs/guide/context-caching)。

### 3.2 DeepSeek（`DEEPSEEK_PRICES`，CNY，峰谷分时）

来源：<https://api-docs.deepseek.com/quick_start/pricing/>

| id | 匹配的模型名 | 缓存命中 | 输入 | 输出 | 上下文 |
| --- | --- | ---: | ---: | ---: | ---: |
| `deepseek-flash` | `deepseek-flash`、`deepseek-v4(.1)-flash(-vision-exp)`、带日期后缀的 `deepseek-v4.1-flash-1017`（同一模型）、`deepseek-chat/reasoner`、`dfmodel` | 0.04 | 2.00 | 8.00 | 1,000,000 |
| `deepseek-v4-pro` | `deepseek-v4-pro…`、`dmodel` | 0.30 | 9.00 | 27.00 | 1,000,000 |

**峰谷规则**：峰时 = 工作日（周一至五）北京时间 09:00–12:00 与 14:00–18:00，
且排除中国法定节假日；**其余时段半价**（`offPeakMultiplier: 0.5`）。

- 记录带时间戳时按该时刻的峰/谷精确计价（`ratePeriod` 字段标 `peak`/`off-peak`）。
- **无时间戳时按峰价保守估计**，并标记 `estimated: true`。
- 2026 年法定节假日表硬编码在 `CN_HOLIDAYS_2026`；其他年份只按星期规则判断。

### 3.3 智谱 BigModel（`ZHIPU_PRICES`，CNY）

来源：<https://docs.bigmodel.cn/cn/guide/start/pricing>

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 上下文 | 备注 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `glm-5.4` | 2.00 | 0（限时免费） | 8.00 | 28.00 | 1,000,000 | 官方按量价（2026-12-02 发布，与 GLM-5.3 同档） |
| `glm-5.3-flashx` | 0.57 | 0 | 2.00 | 7.00 | 1,000,000 | |
| `glm-5.3-flash` | 0.23 | 0（限时免费） | 0.80 | 2.80 | 1,000,000 | |
| `glm-5.3` | 2.00 | 0（限时免费） | 8.00 | 28.00 | 1,000,000 | |
| `glm-5.1` | 1.30 | 0 | 6.00 | 24.00 | 202,752 | 标准 `[0, 32K)` 档 |
| `glm-5-turbo` | 1.20 | 0 | 5.00 | 22.00 | 200,000 | 标准 `[0, 32K)` 档 |
| `glm-4.7-flashx` | 0.10 | 0 | 0.50 | 3.00 | 200,000 | |
| `glm-4.7` | 0.60 | 0 | 3.00 | 14.00 | 204,800 | 标准 `[0, 32K)` 档 |
| `glm-4.6` | 0.11 | 0 | 0.60 | 2.20 | 204,800 | USD |

### 3.4 Google Gemini（`GOOGLE_PRICES`，USD，Gemini CLI 与 Antigravity 用）

来源：<https://ai.google.dev/gemini-api/docs/pricing>（2026-11-26 核对）。

Antigravity 记录的服务 id 带思考档位后缀（`gemini-4-hydrogen-xhigh/-high/-medium/-low`），
variant ladder 会剥掉后缀后命中下表裸 id 行——后缀不影响刊例价。

- Gemini 4 全系只支持隐式缓存（无独立缓存写入计量），缓存命中约为输入价的 5%
  （$0.10/$0.15/$0.075）；Antigravity transcript 从不记录缓存写入。
- Carbon / Argon 为首发限时价（2026-12-01 起翻倍为 $4/$20），表内为当前价。
- 3.8 / 3.6 Flash 为首发限时价（2027-01-01 起翻倍为 $1.50/$7.50），表内为当前价。

| id | 缓存命中 | 输入 | 输出 | 上下文 | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| `gemini-4-carbon` | 0.10 | 2.00 | 10.00 | 1,048,576 | 旗舰推理；2026-12-01 起 $4/$20 |
| `gemini-4-argon` | 0.10 | 2.00 | 10.00 | 1,048,576 | 高效前沿推理；2026-12-01 起 $4/$20 |
| `gemini-4-neon` | 0.15 | 3.00 | 15.00 | 1,048,576 | 2026-11-18 发布 |
| `gemini-4-hydrogen` | 0.075 | 1.50 | 7.50 | 1,048,576 | Antigravity 默认模型；档位后缀（-xhigh 等）同价 |
| `gemini-3.1-pro` | 0.20 | 2.00 | 12.00 | 1,048,576 | >200K 提示时输入×2、输出×1.5（长上下文阶梯） |
| `gemini-3.8-flash` | 0.075 | 0.75 | 3.75 | 1,048,576 | 限时价；2027-01-01 起 $1.50/$7.50 |
| `gemini-3.7-flash` | 0.075 | 0.75 | 3.75 | 1,048,576 | 端点已路由到 3.8 Flash，同价 |
| `gemini-3.6-flash` | 0.075 | 0.75 | 3.75 | 1,048,576 | 限时价；`gemini-3.5-flash` 亦路由到此 |
| `gemini-3.5-flash-lite` | 0.03 | 0.30 | 2.50 | 1,048,576 | |
| `gemini-3.1-flash-lite` | 0.025 | 0.25 | 1.50 | 1,048,576 | |
| `gemini-2.5-flash-lite` | 0.01 | 0.10 | 0.40 | 1,048,576 | 全表最低价，无下线日期 |
| `gemini-3-flash` | 0.05 | 0.50 | 3.00 | 1,048,576 | Preview |
| `gemini-2.5-pro` | 0.125 | 1.25 | 10.00 | 1,048,576 | >200K 提示时输入×2、输出×1.5 |
| `gemini-2.5-flash` | 0.03 | 0.30 | 2.50 | 1,048,576 | |

### 3.5 Qwen / 阿里（`QWEN_PRICES`，USD）

来源：[阿里云 Model Studio 官方定价](https://www.alibabacloud.com/help/en/model-studio/model-pricing)。

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 上下文 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `qwen4-max` | 0.075 | 1.875 | 1.50 | 4.50 | 1,000,000 |
| `qwen3.8-max-preview` | 0.25 | 2.50 | 2.00 | 6.00 | 1,000,000 |
| `qwen3.8-flash` | 0.016 | 0.20 | 0.15 | 0.47 | 1,000,000 |
| `qwen3.7-max` | 0.50 | 3.125 | 2.50 | 7.50 | 1,000,000 |
| `qwen3.7-flash` | 0.006 | 0.0375 | 0.03 | 0.13 | 1,000,000 |
| `qwen3.7-plus` / `qwen3.7` | 0.04 | 0.50 | 0.40 | 1.60 | 1,000,000 |
| `qwen3.6-flash` | 0.04 | 0.50 | 0.25 | 1.50 | 1,000,000 |
| `qwen3.6-plus` | 0.05 | 0.625 | 0.50 | 3.00 | 1,000,000 |
| `qwen3.5-plus` | 0.02 | 0.25 | 0.40 | 2.40 | 1,000,000 |
| `qwen3-max` | 0.30 | 2.50 | 1.60 | 6.40 | 262,144 |
| `qwen3-coder-plus` / `qwen3-coder` | 0.20 | 1.00 | 1.00 | 5.00 | 1,000,000 |

`qwen3.8-flash` 的价格曾与 dsh 自身的成本表（dsh-cost-meter，2026-10-03）核对，
保证两个仪表盘对同一模型计价一致。

### 3.6 MiniMax（`MINIMAX_PRICES`，QoderCN `mmodel` 用）

来源：[MiniMax 开放平台官方定价](https://platform.minimaxi.com/document/Price)。
M3 使用官方中国 CNY 价，M2.7 保留国际 USD 价；未单列缓存写入时按输入价计。

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 上下文 | 币种 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `minimax-m3.1-flash` | 0.015 | 继承输入 | 0.15 | 0.60 | 1,000,000 | USD |
| `minimax-m3` | 0.42 | 继承输入 | 2.10 | 8.40 | 1,000,000 | CNY |
| `minimax-m2.7-highspeed` | 0.06 | 0.375 | 0.60 | 2.40 | 204,800 | USD |
| `minimax-m2.7` | 0.06 | 0.375 | 0.30 | 1.20 | 1,000,000 | USD |
| `minimax-m2.5` | 0.03 | 0.375 | 0.30 | 1.20 | 204,800 | USD |

### 3.7 其他厂商补充（`VENDOR_EXTRA_PRICES`）

| id | 缓存命中 | 缓存写入 | 输入 | 输出 | 上下文 | 币种 / 备注 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `glm-5.2` | 2.00 | 0 | 8.00 | 28.00 | 1,000,000 | CNY |
| `glm-5` | 2.00 | 0 | 4.00 | 16.00 | 1,000,000 | CNY |
| `hy4` / `hy4-preview` | 0.042 | 继承输入 | 0.834 | 2.501 | 1,048,576 | USD（估算，OpenCode Go / TokenHub 目录价） |
| `hy3` / `hy3-x` | 0.035 | 0.14 | 0.14 | 0.58 | 192,000 | USD（估算，OpenCode Go 目录镜像） |
| `step-5-preview` | 0.10 | 继承输入 | 1.00 | 2.70 | 1,000,000 | USD |
| `mimo-v2.6-pro` | 0.0036 | 继承输入 | 0.435 | 0.87 | 1,048,576 | USD |
| `mimo-v2.6-flash` | 0.0028 | 继承输入 | 0.14 | 0.28 | 1,048,576 | USD |

### 3.7a xAI Grok（`XAI_PRICES`，USD）

来源：<https://docs.x.ai/developers/pricing>。≥200K 输入走长上下文阶梯（标准版输入/输出/缓存×2，Fast 版×1.5）。

| id | 缓存命中 | 输入 | 输出 | 上下文 | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| `grok-4.7-fast` | 1.00 | 4.00 | 12.00 | 500,000 | Cursor / Grok Build 2× 高速档 |
| `grok-4.7` | 0.50 | 2.00 | 6.00 | 500,000 | 兼容 `-xhigh`/`-high`/`-medium`/`-low` 思考后缀 |
| `grok-4.6` | 0.50 | 2.00 | 6.00 | 500,000 | |
| `grok-4.3` | 0.20 | 1.25 | 2.50 | 1,000,000 | |
| `grok-4.20` | 0.20 | 1.25 | 2.50 | 1,000,000 | |
| `grok-4.1-fast` | 0.05 | 0.20 | 0.50 | 128,000 | |
| `grok-build-0.1` | 0.20 | 1.00 | 2.00 | 256,000 | |

### 3.7b Cursor Composer（`CURSOR_PRICES`，USD）

来源：<https://cursor.com/docs/models>。

| id | 缓存命中 | 输入 | 输出 | 上下文 |
| --- | ---: | ---: | ---: | ---: |
| `composer-2.5-fast` | 0.50 | 3.00 | 15.00 | 200,000 |
| `composer-2.5` | 0.20 | 0.50 | 2.50 | 200,000 |

### 3.8 OpenAI（`OPENAI_PRICES`，USD，Codex provider 用）

来源：<https://developers.openai.com/api/docs/pricing>
所有带 `longContextThreshold: 272_000` 的模型：**单请求输入总量超过 272K** 时，
输入与缓存价格 ×2、输出 ×1.5（按整个请求计，不拆分）。

| id | 缓存命中 | 缓存写入(30m / 12h) | 输入 | 输出 | 上下文 | 长上下文阶梯 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `gpt-6.2-astra` | 0.40 | 10.00 / 20.00 | 8.00 | 40.00 | 1,050,000 | 是 |
| `gpt-6.2-sol`（含裸 `gpt-6.2`） | 0.10 | 2.50 / 5.00 | 2.00 | 10.00 | 1,050,000 | 是 |
| `gpt-6.1-terra` | 0.05 | 1.25 / 2.50 | 1.00 | 5.00 | 1,050,000 | 是 |
| `gpt-6.1-sol`（含裸 `gpt-6.1`） | 0.10 | 2.50 / 5.00 | 2.00 | 10.00 | 1,050,000 | 是 |
| `gpt-6-astra` | 1.00 | 12.50 / 25.00 | 10.00 | 50.00 | 1,050,000 | 是 |
| `gpt-6-sol` | 0.20 | 2.50 / 5.00 | 2.00 | 10.00 | 1,050,000 | 是 |
| `gpt-6-luna` | 0.01 | 0.125 / 0.25 | 0.10 | 0.50 | 1,050,000 | 是 |
| `gpt-5.6-sol`（含裸 `gpt-5.6`） | 0.40 | 5.00 / 10.00 | 4.00 | 20.00 | 1,050,000 | 是 |
| `gpt-5.6-terra` | 0.20 | 2.50 / 5.00 | 2.00 | 12.00 | 1,050,000 | 是 |
| `gpt-5.6-luna` | 0.02 | 0.25 / 0.50 | 0.20 | 1.20 | 1,050,000 | 是 |
| `gpt-5.5` | 0.50 | 继承输入 | 5.00 | 30.00 | 1,050,000 | 是 |
| `gpt-5.4-mini` | 0.075 | 继承输入 | 0.75 | 4.50 | 400,000 | 否 |
| `gpt-5.4-nano` | 0.02 | 继承输入 | 0.20 | 1.25 | 400,000 | 否 |
| `gpt-5.4` | 0.25 | 继承输入 | 2.50 | 15.00 | 1,050,000 | 是 |
| `gpt-5.3-codex` / `gpt-5.2` | 0.175 | 继承输入 | 1.75 | 14.00 | 400,000 | 否 |
| `gpt-5-mini` | 0.025 | 继承输入 | 0.25 | 2.00 | 400,000 | 否 |
| `gpt-5-nano` | 0.005 | 继承输入 | 0.05 | 0.40 | 400,000 | 否 |
| `gpt-5`（含 o3/o4-mini） | 0.125 | 继承输入 | 1.25 | 10.00 | 400,000 | 否 |
| `gpt-4.1-mini` / `gpt-4.1` | 0.10 / 0.50 | 继承输入 | 0.40 / 2.00 | 1.60 / 8.00 | 1,047,576 | 否 |
| `gpt-4o-mini` / `gpt-4o` | 0.075 / 1.25 | 继承输入 | 0.15 / 2.50 | 0.60 / 10.00 | 128,000 | 否 |
| `o3` | 0.50 | 继承输入 | 2.00 | 8.00 | 200,000 | 否 |
| `codex-auto-review` | 0.02 | 继承输入 | 0.20 | 1.20 | — | **估算价**（计划内后台模型，无公开牌价） |

Codex rollout 的 `cache_write_input_tokens` 没有 30m/12h 类型，非零写入按两档简单平均并标记估算。

### 3.9 Anthropic（`CLAUDE_PRICES`，USD，Claude Code provider 用）

来源：[Claude 官方模型与定价](https://platform.claude.com/docs/en/docs/about-claude/models/overview)
缓存读取通常为输入 10%（Opus/Sonnet 5.5 为 5%，Fable/Mythos 5.1/5.2 为 2.5%）；5min 写入 = 输入 1.25×，1h 写入 = 输入 2×。
**特定版本行排在泛家族行之前，首个命中即用。**

| id | 匹配 | 缓存命中 | 缓存写入(5min / 1h) | 输入 | 输出 | 上下文 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `claude-fable-5-2` | `fable-5-2` / `mythos-5-2`（2026-11-09 发布） | 0.20 | 10.00 / 16.00 | 8.00 | 40.00 | 1,000,000 |
| `claude-fable-5-1` | `fable-5-1` / `mythos-5-1` | 0.25 | 12.50 / 20.00 | 10.00 | 50.00 | 1,000,000 |
| `claude-fable-5` | `fable` / `mythos`（其余 Fable/Mythos 5） | 0.25 | 12.50 / 20.00 | 10.00 | 50.00 | 1,000,000 |
| `claude-opus-5-5` | `opus-5-5`（2026-09-22 发布，比 Opus 5 便宜 20%，缓存读 $0.20） | 0.20 | 5.00 / 8.00 | 4.00 | 20.00 | 1,000,000 |
| `claude-opus-5` | `opus-5`、`opus-4.5~4.9`（同价代） | 0.50 | 6.25 / 10.00 | 5.00 | 25.00 | 1,000,000 |
| `claude-sonnet-5-5` | `sonnet-5-5` | 0.10 | 2.50 / 4.00 | 2.00 | 10.00 | 1,000,000 |
| `claude-sonnet-5` | `sonnet-5` | 0.20 | 2.50 / 4.00 | 2.00 | 10.00 | 1,000,000 |
| `claude-haiku-5-5` | `haiku-5-5`（>100K 提示全分项×5） | 0.01 | 0.125 / 0.20 | 0.10 | 0.50 | 1,000,000 |
| `claude-haiku-4-5` | `haiku-4-5` | 0.10 | 1.25 / 2.00 | 1.00 | 5.00 | 200,000 |
| `claude-3-haiku` | `3-haiku` | 0.03 | 0.30 / 0.50 | 0.25 | 1.25 | 200,000 |
| `claude-sonnet` | `sonnet`（3.5/3.7/4/4.5/4.6 同价） | 0.30 | 3.75 / 6.00 | 3.00 | 15.00 | 200,000 |
| `claude-opus` | `opus`（3/4/4.1 旧 $15 档） | 1.50 | 18.75 / 30.00 | 15.00 | 75.00 | 200,000 |
| `claude-3-5-haiku` | 其余 `haiku` | 0.08 | 1.00 / 1.60 | 0.80 | 4.00 | 200,000 |

Claude 原始 `usage.cache_creation.ephemeral_5m_input_tokens` 与 `ephemeral_1h_input_tokens`（兼容旧测试写法 `*_write_tokens`）
会分别保留并精确计价；只有旧记录缺少该分类时，才对未分类部分按两档简单平均。

### 3.10 回退价（`FALLBACK_PRICE`）

```js
{ id: "kimi-k2.6", cacheHit: 1.1, input: 6.5, output: 27.0, currency: "CNY", estimated: true }
```

无法识别的模型按 K2.6 标价估算，界面显示「估算」徽标。**回退价只影响显示的估算
费用**——QoderCN CLI 等 credits-only 工具完全不进入费用路径。

## 4. 自定义价格（settings.customPrices）

在界面「价目」页编辑，存储于 `~/.doramonitor/config.json`：

```json
{ "model": "my-proxy-model", "currency": "USD", "input": 2, "cacheHit": 0.2, "output": 10, "label": "可选备注" }
```

- **匹配规则**：model 字段大小写不敏感，**先精确后子串，最长 pattern 优先**
  （如 `glm-5.3-flash` 会赢过 `glm-5.3`）。
- **留空的分项沿用官方价**：例如只想改 DeepSeek 的输入价，cacheHit/output 留空
  即可继续享受其峰谷分时价，而不是错误地继承 Kimi 回退价（有专门测试守护）。
- 三个价格全为空的条目保存时被丢弃。
- 保存后服务端会 `invalidate()` + 强制重扫，费用立即重算。

## 5. 汇率（fxRate）

- 语义：**USD → CNY**，默认 6.67（2026-10 市场中间价），合法范围 (0, 100000)。
- 只影响美元厂商的入账与美元显示；界面上改汇率后立即重算。
- CLI 状态栏的货币符号优先级：命令行 flag > settings.currencySymbol >
  `~/.kimi-code/kimi-status.toml` 的 `currency_symbol` > `"$"`。

## 6. 维护指南：如何新增/更新一个价格

1. 打开 `src/pricing.js`，找到对应厂商表（`KIMI_PRICES` / `DEEPSEEK_PRICES` / …）。
2. 新增行时**注意顺序**：更具体的 id（如 `-highspeed`、版本号更高的）必须排在
   泛匹配行之前。
3. `patterns` 同时覆盖裸 id 与带前缀写法（`/^kimi-k3.1-pro$/i`、
   `/kimi[_-]?k3[._-]1/i` 等），用 `_`/`-`/`.` 等价类放宽。
4. 若该模型还没有公开牌价，参考 `kimi-for-coding` 的做法：先映射到最接近的
   官方行并在注释中写明依据与日期；不要发明价格。
5. 在 `test/pricing.test.js` 加对应断言（精确价 + `estimated` 标记 +
   `listPrices` 完整性）。
6. 执行 `npm test`，然后**重启服务**（Node 启动时加载价格表到内存，改代码不重启
   不生效）并刷新页面。

历史依据举例（写在代码注释里）：K3.1 Pro 定价核实于 2026-10-24 Kimi 开放平台
定价页；`kimi-for-coding` 按计划模型选择器显示（K2.8 Preview）暂按 K2.7 Code
计价，等官方公布 K2.8 API 价后再迁移。
