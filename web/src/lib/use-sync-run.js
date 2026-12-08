import { useCallback, useEffect, useState } from "react";
import { cancelSync, syncNow } from "@/lib/backend";
import { getSyncProgress, subscribeSyncProgress } from "@/lib/sync-progress";

/**
 * 手动同步：暴露运行状态、当前阶段与取消入口。
 * 取消只在阶段边界生效（服务端在下一步开始前检查），所以按钮会先进入「正在取消」。
 */
export function useSyncRun() {
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState(getSyncProgress);

  useEffect(() => subscribeSyncProgress(setProgress), []);

  const start = useCallback(async () => {
    setRunning(true);
    setCancelling(false);
    try {
      return await syncNow();
    } finally {
      setRunning(false);
      setCancelling(false);
    }
  }, []);

  const cancel = useCallback(async () => {
    setCancelling(true);
    try {
      await cancelSync();
    } catch {
      setCancelling(false);
    }
  }, []);

  return { running, cancelling, progress: running ? progress : null, start, cancel };
}
