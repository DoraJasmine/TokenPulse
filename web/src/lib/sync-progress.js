/**
 * 手动同步的阶段进度：服务端通过 SSE `sync-progress` 推送，这里只做最近一次的缓存，
 * 供任意组件订阅（按钮、提示条），不必各自开一条 EventSource。
 */
let current = null;
const listeners = new Set();

export function getSyncProgress() {
  return current;
}

export function setSyncProgress(next) {
  current = next || null;
  for (const listener of listeners) listener(current);
}

export function subscribeSyncProgress(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
