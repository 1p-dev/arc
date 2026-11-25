import type { GatewayClient } from "@/gateway/client";
import { getCachedUiPrefs, loadUiPrefs, patchCachedUiPrefs } from "@/gateway/uiPrefsCache";

/**
 * How an app opens in the side panel, by the person's choice: the whole app, or one of its tabs alone (A-1123-01;
 * Frank, 25 Nov 2026, 13:08: "both ways - can we make this system flexible, so people can decide with their agents").
 * The runtime's `apps/panel-view.ts` owns the shape; this reads and writes the same ui.prefs key, and the agent sets
 * it with the `apps` tool's `prefer`.
 */
export const APP_PANEL_VIEW_PREFS_KEY = "apps.panelView";

export type AppPanelView = { panel: "whole" } | { panel: "tab"; tab: string };

const TAB = /^[a-z][a-z0-9-]{0,23}$/;

/** The tabs Live arc has, in its own names and the words its tab row shows (Ada 09c5c458's tabs.js). */
export const ARC_LIVE_TABS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "now", label: "Now" },
  { id: "organization", label: "Organization" },
  { id: "activity", label: "Activity" },
  { id: "tasks", label: "Tasks" },
  { id: "decisions", label: "Decisions" },
  { id: "chats", label: "Chats" },
];

function readEntry(value: unknown): AppPanelView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as { panel?: unknown; tab?: unknown };
  if (entry.panel === "whole") return { panel: "whole" };
  if (entry.panel === "tab" && typeof entry.tab === "string" && TAB.test(entry.tab)) return { panel: "tab", tab: entry.tab };
  return null;
}

function readAll(value: unknown): Record<string, AppPanelView> {
  const out: Record<string, AppPanelView> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = readEntry(raw);
    if (entry) out[key] = entry;
  }
  return out;
}

/** One of Arc's own apps' choice, from the prefs this page holds: the whole app until the person chooses. */
export function readArcAppPanelView(prefs: Record<string, unknown>, appName: string): AppPanelView {
  return readAll(prefs[APP_PANEL_VIEW_PREFS_KEY])[`arc/${appName}`] ?? { panel: "whole" };
}

/** The view an app tab opens at for that choice: nothing for the whole app, its tab alone otherwise. */
export function appPanelQuery(view: AppPanelView): string | undefined {
  return view.panel === "tab" ? new URLSearchParams({ tab: view.tab, single: "1" }).toString() : undefined;
}

/** The choice, read fresh from the instance when it can be (another browser or an agent may have set it). */
export async function loadArcAppPanelView(gateway: GatewayClient | null, appName: string): Promise<AppPanelView> {
  if (!gateway) return { panel: "whole" };
  try {
    return readArcAppPanelView(await loadUiPrefs(gateway), appName);
  } catch {
    return readArcAppPanelView(getCachedUiPrefs(gateway), appName);
  }
}

/** Writes one of Arc's own apps' choice, beside the others', to the instance's ui.prefs. */
export async function saveArcAppPanelView(gateway: GatewayClient, appName: string, view: AppPanelView): Promise<boolean> {
  const next = { ...readAll((await loadUiPrefs(gateway))[APP_PANEL_VIEW_PREFS_KEY]), [`arc/${appName}`]: view };
  patchCachedUiPrefs(gateway, { [APP_PANEL_VIEW_PREFS_KEY]: next });
  try {
    const res = await gateway.request("ui.prefs.set", { prefs: { [APP_PANEL_VIEW_PREFS_KEY]: next } });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Where the Organisation pop-up's "Open full map" opens Live arc (Frank, 25 Nov 2026, 14:48): the preview pane beside
 * the chat (the default), a pop-out window, or a browser tab; every chat's choice, and a chat's own over it. The
 * runtime's `apps/panel-view.ts` owns the shape; the agent sets it with the `apps` tool's `prefer` (`fullMap`).
 */
export const FULL_MAP_OPENS_PREFS_KEY = "apps.fullMapOpens";
export const FULL_MAP_TARGETS = ["panel", "window", "browser"] as const;
export type FullMapTarget = (typeof FULL_MAP_TARGETS)[number];
export const FULL_MAP_TARGET_LABEL: Record<FullMapTarget, string> = {
  panel: "Preview pane",
  window: "Pop-out window",
  browser: "Browser tab",
};
const FULL_MAP_CHATS_MAX = 200;

export type FullMapOpens = { all?: FullMapTarget; chats: Record<string, FullMapTarget> };

export function isFullMapTarget(value: unknown): value is FullMapTarget {
  return typeof value === "string" && (FULL_MAP_TARGETS as readonly string[]).includes(value);
}

export function readFullMapOpens(prefs: Record<string, unknown>): FullMapOpens {
  const raw = prefs[FULL_MAP_OPENS_PREFS_KEY];
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const stored = value.chats && typeof value.chats === "object" && !Array.isArray(value.chats) ? (value.chats as Record<string, unknown>) : {};
  const chats: Record<string, FullMapTarget> = {};
  for (const [key, target] of Object.entries(stored)) if (isFullMapTarget(target)) chats[key] = target;
  return { ...(isFullMapTarget(value.all) ? { all: value.all } : {}), chats };
}

/** Where Full map opens from this chat: its own choice, else every chat's, else the preview pane. */
export function fullMapTargetFor(opens: FullMapOpens, sessionKey: string | null | undefined): FullMapTarget {
  return (sessionKey ? opens.chats[sessionKey] : undefined) ?? opens.all ?? "panel";
}

export async function loadFullMapOpens(gateway: GatewayClient | null): Promise<FullMapOpens> {
  if (!gateway) return { chats: {} };
  try {
    return readFullMapOpens(await loadUiPrefs(gateway));
  } catch {
    return readFullMapOpens(getCachedUiPrefs(gateway));
  }
}

/** Writes every chat's choice (`chat` absent), or one chat's (null follows every chat's again). */
export async function saveFullMapOpens(
  gateway: GatewayClient,
  change: { target: FullMapTarget | null; chat?: string },
): Promise<FullMapOpens> {
  const current = readFullMapOpens(await loadUiPrefs(gateway));
  let next: FullMapOpens;
  if (change.chat === undefined) {
    const { all: _old, ...rest } = current;
    next = change.target ? { ...rest, all: change.target } : rest;
  } else {
    const { [change.chat]: _gone, ...others } = current.chats;
    const chats = change.target ? { ...others, [change.chat]: change.target } : others;
    next = { ...(current.all ? { all: current.all } : {}), chats: Object.fromEntries(Object.entries(chats).slice(-FULL_MAP_CHATS_MAX)) };
  }
  patchCachedUiPrefs(gateway, { [FULL_MAP_OPENS_PREFS_KEY]: next });
  try {
    await gateway.request("ui.prefs.set", { prefs: { [FULL_MAP_OPENS_PREFS_KEY]: next } });
  } catch {
    /* kept in this page's cache; written again on the next change */
  }
  return next;
}
