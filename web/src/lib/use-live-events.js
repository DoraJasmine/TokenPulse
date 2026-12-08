import { useEffect, useState } from "react";
import { invalidateSessionCache } from "@/lib/backend";
import { queryClient } from "@/lib/query-client";
import { setSyncProgress } from "@/lib/sync-progress";

const INVALIDATE = {
  "usage-updated": [["usage"], ["usage-meta"], ["tools"]],
  "sync-updated": [["usage"], ["usage-meta"], ["tools"]],
  "sessions-updated": [["sessions"]],
  "quota-updated": [["limits"], ["quota-overview"]],
  "config-updated": [["settings"], ["mcp"], ["skills"], ["usage"]],
};

/**
 * Subscribe to GET /api/events. EventSource reconnects on its own.
 * The banner state flips to "reconnecting" only after the socket has been
 * down for 3 seconds, so a brief blip stays quiet.
 */
export function useLiveEvents() {
  const [connectionState, setConnectionState] = useState("connected");

  useEffect(() => {
    let es = null;
    let revision = null;
    let everConnected = false;
    let downSince = 0;
    let closed = false;

    const applyHello = (raw) => {
      if (closed) return;
      setConnectionState("connected");
      downSince = 0;
      let next = null;
      try {
        next = JSON.parse(raw).revision ?? null;
      } catch {
        next = null;
      }
      if (everConnected && revision && next && next !== revision) {
        queryClient.invalidateQueries({ refetchType: "active" });
      }
      everConnected = true;
      revision = next || revision;
    };

    const connect = () => {
      es = new EventSource("/api/events");
      es.addEventListener("hello", (ev) => applyHello(ev.data));
      es.addEventListener("sync-progress", (ev) => {
        if (closed) return;
        try {
          setSyncProgress(JSON.parse(ev.data));
        } catch {
          /* ignore malformed frame */
        }
      });
      for (const [name, keys] of Object.entries(INVALIDATE)) {
        es.addEventListener(name, () => {
          if (closed) return;
          if (name === "sessions-updated") invalidateSessionCache();
          for (const queryKey of keys) {
            queryClient.invalidateQueries({ queryKey, refetchType: "active" });
          }
        });
      }
      es.onerror = () => {
        if (!downSince) downSince = Date.now();
      };
    };

    connect();
    const watch = setInterval(() => {
      if (!es || es.readyState === EventSource.OPEN) {
        downSince = 0;
        return;
      }
      if (!downSince) downSince = Date.now();
      if (Date.now() - downSince >= 3000) setConnectionState("reconnecting");
    }, 500);

    return () => {
      closed = true;
      clearInterval(watch);
      es?.close();
    };
  }, []);

  return { connectionState };
}
