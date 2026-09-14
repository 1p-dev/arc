import { useCallback, useEffect, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/**
 * Is prompt capture switched on for this instance?
 *
 * `diagnostics.promptCapture` is off by default (operator, 2026-09-14). While
 * it is off the runtime writes no captures, `observe.*` and
 * `prompt-config.system-prompt` refuse, and this hook is what keeps the
 * Observe page out of the navigation AND out of the route table rather than
 * leaving a page that loads and then says "nothing here".
 *
 * Unknown reads as OFF: a debug surface appearing for a moment on every page
 * load while a request is in flight is worse than one that appears a beat late
 * for the operator who deliberately turned it on.
 *
 * ONE request per page load, cached at module scope, because the gates are read
 * by the sidebar, the admin overview, the admin search index and the route
 * table on the same render. The value is a config flag on the instance the app
 * is connected to, so it does not change under a live page; a reload (or
 * `clearPromptCaptureCache`, which the tests use) is what re-reads it.
 */
let cached: Promise<boolean> | null = null;

export function clearPromptCaptureCache(): void {
  cached = null;
}

export function usePromptCaptureEnabled(): {
  enabled: boolean;
  loading: boolean;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);

  const read = useCallback(async (): Promise<boolean> => {
    cached ??= gw
      .request("config.get", {})
      .then((res) => {
        const payload = res.payload as
          | { config?: { diagnostics?: { promptCapture?: boolean } } }
          | undefined;
        return res.ok && payload?.config?.diagnostics?.promptCapture === true;
      })
      .catch(() => false);
    return cached;
  }, [gw]);

  useEffect(() => {
    let live = true;
    if (status !== "connected") {
      setLoading(true);
      return () => {
        live = false;
      };
    }
    void read().then((value) => {
      if (!live) return;
      setEnabled(value);
      setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [read, status]);

  return { enabled, loading };
}
