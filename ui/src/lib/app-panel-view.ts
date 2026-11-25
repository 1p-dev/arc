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
