import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import type { SessionTokenUsage, SessionTokenWindowBucket } from "./header-chips";

// Token-usage chips (Ollama, Grok) reflect live activity, so they poll faster
// than the slow provider rate-limit chips (Claude / ChatGPT). useVisiblePolling
// still tears the interval down on hidden tabs, so this only fires while the tab
// is visible.
const TOKEN_USAGE_POLL_INTERVAL_MS = 30_000;

/**
 * Common hook: aggregate session-derived token usage for a provider from the
 * runtime's session list, across three rolling windows (1h / 24h / 7d) in one
 * pass. Used by any provider whose usage isn't surfaced through `usage.status`
 * rate-limit windows (Ollama, xAI/Grok) — these aren't capped the same way as
 * Anthropic/OpenAI, so we sum per-session token counts instead.
 *
 * `providerContains` is a case-insensitive substring matched against each
 * session's `modelProvider` server-side (e.g. "ollama", "xai"). The chip in
 * the topbar gets a single headline number (the 24h bucket — closest to
 * "today's usage") and the dropdown panel breaks it down across all three
 * windows to match the Claude / ChatGPT rate-limit panels.
 */
export function useSessionTokenUsage(providerContains: string): SessionTokenUsage | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<SessionTokenUsage | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (status !== "connected") return;
    const id = ++fetchRef.current;
    void (async () => {
      // Server-side aggregate (debug.session.tokenUsage) returns just the
      // per-window token sums — a few numbers — instead of the old 500-session
      // pull (~100KB) we summed client-side on every poll.
      const res = await gw.request("debug.session.tokenUsage", {
        providerContains,
        windowsHours: [1, 24, 168],
      });
      if (id !== fetchRef.current || !res.ok) return;
      const windows = (res.payload as { windows?: Array<{ hours: number; totalTokens: number; sessionCount: number }> })?.windows ?? [];
      const bucket = (hours: number): SessionTokenWindowBucket => {
        const w = windows.find((x) => x.hours === hours);
        return { totalTokens: w?.totalTokens ?? 0, sessionCount: w?.sessionCount ?? 0 }; // secret-scan-ok: token counts, not a credential
      };
      setData({ hour: bucket(1), day: bucket(24), week: bucket(168) });
    })();
  }, [gw, status, providerContains]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  useVisiblePolling(doFetch, status === "connected", TOKEN_USAGE_POLL_INTERVAL_MS);

  return data;
}

/**
 * Poll session-derived token usage ONLY for providers whose active manifest
 * declared `headerChipMode: "token-count"` (Slice 6C). When no token-count
 * provider is installed/configured, zero RPCs are sent.
 */
export function useTokenUsageByProviders(
  providerIds: readonly string[],
): Record<string, SessionTokenUsage | null> {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<Record<string, SessionTokenUsage | null>>({});
  const fetchRef = useRef(0);
  const key = [...new Set(providerIds.map((id) => id.trim().toLowerCase()).filter(Boolean))].sort().join(",");

  const doFetch = useCallback(() => {
    if (status !== "connected" || !key) return;
    const targets = key.split(",");
    const id = ++fetchRef.current;
    void (async () => {
      const results = await Promise.all(
        targets.map(async (providerContains) => {
          try {
            const res = await gw.request("debug.session.tokenUsage", {
              providerContains,
              windowsHours: [1, 24, 168],
            });
            if (!res.ok) return [providerContains, null] as const;
            const windows =
              (res.payload as { windows?: Array<{ hours: number; totalTokens: number; sessionCount: number }> })
                ?.windows ?? [];
            const bucket = (hours: number): SessionTokenWindowBucket => {
              const w = windows.find((x) => x.hours === hours);
              return { totalTokens: w?.totalTokens ?? 0, sessionCount: w?.sessionCount ?? 0 }; // secret-scan-ok: token counts, not a credential
            };
            return [providerContains, { hour: bucket(1), day: bucket(24), week: bucket(168) }] as const;
          } catch {
            return [providerContains, null] as const;
          }
        }),
      );
      if (id !== fetchRef.current) return;
      setData(Object.fromEntries(results));
    })();
  }, [gw, status, key]);

  useEffect(() => {
    if (!key) {
      setData({});
      return;
    }
    doFetch();
  }, [doFetch, key]);

  useVisiblePolling(doFetch, status === "connected" && key.length > 0, TOKEN_USAGE_POLL_INTERVAL_MS);

  return data;
}
