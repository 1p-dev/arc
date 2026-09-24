import { useCallback, useEffect, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { getCachedUiPrefs, loadUiPrefs, patchCachedUiPrefs } from "@/gateway/uiPrefsCache";

/**
 * The model catalogue's news, shown to the operator once per revision.
 *
 * The gateway serves the catalogue's news with its revision (`models.news`,
 * read from the catalogue in hand, so a revision that changes only the news
 * arrives on the next refresh). "Once" is once per OPERATOR, not per browser:
 * the operator uses several devices, so the newest revision whose news they
 * have seen is kept on the gateway, in the ui.prefs bucket (easy.db
 * `ui_preferences`, one row per key for the whole instance), not in this
 * browser's storage. A write there is echoed to every connected client as
 * `ui.prefs.updated`, which closes the news on any other open tab or device.
 *
 * `useUnseenModelNews` is the only way in. Where the seen revision lives is
 * this module's business alone.
 */

/** The ui.prefs key holding the newest revision whose news the operator has seen. */
const SEEN_REVISION_KEY = "modelNews.seenRevision";

export type ModelNews = { revision: number; news: string };

function seenRevisionIn(prefs: unknown): number | null {
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return null;
  const value = (prefs as Record<string, unknown>)[SEEN_REVISION_KEY];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** This revision's news when it has any and the operator has not seen it; otherwise null. */
async function readUnseenModelNews(gateway: GatewayClient): Promise<ModelNews | null> {
  const [response, prefs] = await Promise.all([
    gateway.request("models.news", {}),
    // Forced: another device may have recorded the revision since the last read.
    loadUiPrefs(gateway, { force: true }),
  ]);
  if (!response.ok) return null;
  const payload = response.payload as { revision?: unknown; news?: unknown } | undefined;
  const revision = payload?.revision;
  const news = payload?.news;
  if (typeof revision !== "number" || !Number.isFinite(revision)) return null;
  if (typeof news !== "string" || !news.trim()) return null;
  if ((seenRevisionIn(prefs) ?? -Infinity) >= revision) return null;
  return { revision, news };
}

/** Records the revision as seen. Never lowers the mark another device may have raised. */
async function recordModelNewsSeen(gateway: GatewayClient, revision: number): Promise<void> {
  const seen = Math.max(seenRevisionIn(getCachedUiPrefs(gateway)) ?? revision, revision);
  patchCachedUiPrefs(gateway, { [SEEN_REVISION_KEY]: seen });
  await gateway.request("ui.prefs.set", { prefs: { [SEEN_REVISION_KEY]: seen } });
}

/**
 * The news to show now, and the call that records it as seen.
 *
 * `news` is null while nothing is to be shown: no news in this revision, the
 * operator has seen it, or the gateway is not connected. `markSeen` hides it
 * at once and records the revision on the gateway; a failed write leaves the
 * news to show again on the next visit, never lost.
 */
export function useUnseenModelNews(): { news: ModelNews | null; markSeen: () => void } {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [news, setNews] = useState<ModelNews | null>(null);

  useEffect(() => {
    if (status !== "connected") return;
    let cancelled = false;
    readUnseenModelNews(gateway).then(
      (next) => {
        if (!cancelled) setNews(next);
      },
      () => {
        // Nothing to show is the safe reading of a failed check.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gateway, status]);

  // Seen on another tab or device: the gateway echoes the write to every client.
  const revision = news?.revision;
  useEffect(() => {
    if (revision === undefined) return;
    return gateway.on("ui.prefs.updated", (raw: unknown) => {
      const seen = seenRevisionIn((raw as { prefs?: unknown } | null)?.prefs);
      if (seen !== null && seen >= revision) setNews(null);
    });
  }, [gateway, revision]);

  const markSeen = useCallback(() => {
    if (revision === undefined) return;
    setNews(null);
    recordModelNewsSeen(gateway, revision).catch(() => {
      // Shown again next visit: better twice than never.
    });
  }, [gateway, revision]);

  return { news, markSeen };
}
