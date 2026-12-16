# 额度等效容量测算代码归档（已下线）

> 归档基线：commit `f905ec1`（2026-12-16）。以下源码仅作历史设计参考留存，不参与当前 Rust Workspace 或前端构建编译。
> 配套设计说明见 [../quota-capacity-estimation.md](../quota-capacity-estimation.md)。

## 归档清单

### 后端源码（原 `crates/dm-server/src/quota/`）
- `backend/capacity.rs`：多设备/自定义来源额度容量测算调度与缓存（`compute_capacities`）。
- `backend/estimator.rs`：区间构建、85%/90%/95%/98% 四档缓存命中率等效容量反推算法、置信度评分及单测（当前活跃版本仅保留本区间官方额度消耗 `compute_quota_consumption`）。
- `backend/samples.rs`：手动起止校准（`/api/quota/capacity/calibration`）、测算历史（`/api/quota/capacity/history`）与自定义测算来源（`/api/quota/estimation-sources`）接口实现。

### 前端源码（原 `frontend/src/components/quota/`）
- `frontend/QuotaCapacityPanel.tsx`：四档缓存命中率等效容量对照表与自定义测算来源选择器。
- `frontend/QuotaCalibrationSection.tsx`：手动起止校准控制条。
