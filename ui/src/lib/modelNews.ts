import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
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
 * have seen is kept on the gateway, in the ui.prefs bucket (1p.db
 * `ui_preferences`, one row per key for the whole instance), not in this
 * browser's storage. A write there is echoed to every connected client as
 * `ui.prefs.updated`, which closes the news on any other open tab or device.
 *
 * `useUnseenModelNews` is the only way in. Where the seen revision lives is
 * this module's business alone.
 */

/** The ui.prefs key holding the newest revision whose news the operator has seen. */
const SEEN_REVISION_KEY = "modelNews.seenRevision";

/** How long after one check a page change checks for news again: two small reads, at most twice a minute. */
export const NEWS_RECHECK_MS = 30_000;

/** One news item: a revision's Markdown, as the catalogue published it. */
export type ModelNewsItem = { revision: number; text: string };

/**
 * What to show: every item published since the operator's mark, newest first
 * (the gateway caps how many), and the catalogue's CURRENT revision, which is
 * what dismissing records. An instance that jumped several revisions in one
 * update shows every item it skipped, not only the current revision's.
 */
export type ModelNews = { revision: number; items: ModelNewsItem[] };

function seenRevisionIn(prefs: unknown): number | null {
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return null;
  const value = (prefs as Record<string, unknown>)[SEEN_REVISION_KEY];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The well-formed items in an answer: a revision number and non-empty text. Anything else is set aside. */
function newsItemsIn(value: unknown): ModelNewsItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ModelNewsItem[] => {
    if (!item || typeof item !== "object") return [];
    const { revision, text } = item as { revision?: unknown; text?: unknown };
    return typeof revision === "number" && Number.isFinite(revision) && typeof text === "string" && text.trim()
      ? [{ revision, text }]
      : [];
  });
}

/** The news published since the operator's mark, when there is any; otherwise null. */
async function readUnseenModelNews(gateway: GatewayClient): Promise<ModelNews | null> {
  // Forced: another device may have recorded a revision since the last read.
  const seen = seenRevisionIn(await loadUiPrefs(gateway, { force: true })) ?? 0;
  const response = await gateway.request("models.news", { since: seen });
  if (!response.ok) return null;
  const payload = response.payload as { revision?: unknown; items?: unknown } | undefined;
  const revision = payload?.revision;
  if (typeof revision !== "number" || !Number.isFinite(revision) || seen >= revision) return null;
  const items = newsItemsIn(payload?.items)
    .filter((item) => item.revision > seen)
    .sort((a, b) => b.revision - a.revision);
  return items.length > 0 ? { revision, items } : null;
}

/** Records the revision as seen. Never lowers the mark another device may have raised. */
export async function recordModelNewsSeen(gateway: GatewayClient, revision: number): Promise<void> {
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
export function useUnseenModelNews(enabled = true): { news: ModelNews | null; markSeen: () => void } {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { pathname } = useLocation();
  const [news, setNews] = useState<ModelNews | null>(null);
  // Read by the check, not a trigger of it: closing the news must not check at
  // once, or the check could read the prefs before the seen write lands.
  const showing = useRef(false);
  showing.current = news !== null;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  // When the last check went out, so a page change checks again only after
  // NEWS_RECHECK_MS. A check is not cancelled by a page change, or news found
  // just as the operator moved on would wait for the next check.
  const lastCheck = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Checked when the gateway connects and again on a later page change, so a
  // revision the catalogue refreshes to while the app is open shows on the
  // next page the operator opens (operator, 2026-09-26: "i would expect it to
  // show - maybe next time i went to a new page"). Not while the news is open,
  // and not before first-run setup has finished on a pre-onboarding bypass route.
  useEffect(() => {
    if (!enabled || status !== "connected") {
      lastCheck.current = 0;
      return;
    }
    if (showing.current) return;
    const now = Date.now();
    if (lastCheck.current !== 0 && now - lastCheck.current < NEWS_RECHECK_MS) return;
    lastCheck.current = now;
    readUnseenModelNews(gateway).then(
      (next) => {
        if (mounted.current && enabledRef.current && next) setNews(next);
      },
      () => {
        // Nothing to show is the safe reading of a failed check.
      },
    );
  }, [enabled, gateway, status, pathname]);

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
    // The next page change waits a full interval, by when the write has landed.
    lastCheck.current = Date.now();
    recordModelNewsSeen(gateway, revision).catch(() => {
      // Shown again next visit: better twice than never.
    });
  }, [gateway, revision]);

  return { news, markSeen };
}
