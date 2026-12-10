import { useEffect, useState } from "react";

import { UsagePage } from "./UsagePage";

type Health =
  | { status: "checking" }
  | { status: "ready"; pid: number }
  | { status: "unavailable" };

type EventStatus = "connecting" | "connected" | "reconnecting";

const eventLabels: Record<EventStatus, string> = {
  connecting: "正在连接",
  connected: "已收到 hello",
  reconnecting: "连接中断，正在重连",
};

export function ConnectionPage() {
  const [health, setHealth] = useState<Health>({ status: "checking" });
  const [events, setEvents] = useState<EventStatus>("connecting");
  const [revision, setRevision] = useState("");

  useEffect(() => {
    const controller = new AbortController();

    async function checkHealth() {
      try {
        const response = await fetch("/api/health", { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`Health check failed (${response.status})`);
        }

        const data: unknown = await response.json();
        if (
          !data ||
          typeof data !== "object" ||
          !("ok" in data) ||
          data.ok !== true ||
          !("pid" in data) ||
          typeof data.pid !== "number"
        ) {
          throw new Error("Invalid health response");
        }
        if (!controller.signal.aborted) {
          setHealth({ status: "ready", pid: data.pid });
        }
      } catch {
        if (!controller.signal.aborted) {
          setHealth({ status: "unavailable" });
        }
      }
    }

    void checkHealth();

    const stream = new EventSource("/api/events");
    function applyRevision(event: MessageEvent<string>) {
      const payload: unknown = JSON.parse(event.data);
      if (payload && typeof payload === "object" && "revision" in payload &&
          typeof payload.revision === "string") {
        setRevision(payload.revision);
      }
    }
    stream.addEventListener("hello", (event) => {
      setEvents("connected");
      applyRevision(event);
    });
    stream.addEventListener("usage-updated", applyRevision);
    stream.addEventListener("error", () => setEvents("reconnecting"));

    return () => {
      controller.abort();
      stream.close();
    };
  }, []);

  const healthLabel =
    health.status === "ready"
      ? `正常（PID ${health.pid}）`
      : health.status === "checking"
        ? "正在检查"
        : "无法连接";

  return (
    <main aria-labelledby="app-title">
      <h1 id="app-title">DoraMonitor</h1>
      <dl aria-live="polite">
        <dt>服务地址</dt>
        <dd><code>{window.location.origin}</code></dd>
        <dt>健康检查</dt>
        <dd>{healthLabel}</dd>
        <dt>实时事件</dt>
        <dd>{eventLabels[events]}</dd>
      </dl>
      <UsagePage revision={revision} />
    </main>
  );
}
