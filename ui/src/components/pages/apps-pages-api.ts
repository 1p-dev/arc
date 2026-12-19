import type { GatewayClient } from "@/gateway/client";
import { isAppName, isAppProjectId, type AppAddress } from "@/lib/app-routes";
import type { AppPage, PageItem, PageItemScope, PageItemWhat } from "./page-types";

/**
 * Thin client helpers for `apps.pages.list` and configurable page window URLs.
 * Mirrors the runtime shape (`runtime/src/apps/types.ts` and `rpc.ts`) without importing from `runtime/`.
 */

export const APPS_PAGES_LIST = "apps.pages.list";

const PAGE_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export function isAppPageId(value: unknown): value is string {
  return typeof value === "string" && PAGE_ID_PATTERN.test(value);
}

/** Standalone window route for a configurable page (`/pages/window/<pageId>` or `/pages/window/<pageId>/<itemId>`). */
export function pageWindowHref(pageId: string, itemId?: string | null): string | null {
  if (!isAppPageId(pageId)) return null;
  if (itemId && isAppPageId(itemId)) {
    return `/pages/window/${pageId}/${itemId}`;
  }
  return `/pages/window/${pageId}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readAppAddress(value: unknown): AppAddress | null {
  const ref = asRecord(value);
  if (!isAppName(ref.name)) return null;
  if (ref.source === "arc") return { source: "arc", name: ref.name };
  if (ref.source === "project" && isAppProjectId(ref.projectId)) {
    return { source: "project", projectId: ref.projectId, name: ref.name };
  }
  return null;
}

function readPageItemWhat(value: unknown): PageItemWhat | null {
  const what = asRecord(value);
  if (what.kind === "arc" && what.page === "dashboard") {
    return { kind: "arc", page: "dashboard" };
  }
  if (what.kind === "app") {
    const ref = readAppAddress(what.ref);
    if (!ref) return null;
    const view = typeof what.view === "string" && isAppPageId(what.view) ? what.view : undefined;
    return view ? { kind: "app", ref, view } : { kind: "app", ref };
  }
  return null;
}

function readPageItem(value: unknown): PageItem | null {
  const item = asRecord(value);
  if (!isAppPageId(item.id) || typeof item.title !== "string") return null;
  const scope: PageItemScope = item.scope === "site" ? "site" : "project";
  const what = readPageItemWhat(item.what);
  if (!what) return null;
  return {
    id: item.id,
    title: item.title,
    scope,
    what,
  };
}

/** Forgiving parser for an `apps.pages.list` response payload (`{ pages: AppPage[] }`). */
export function readAppPages(payload: unknown): AppPage[] {
  const raw = asRecord(payload).pages;
  if (!Array.isArray(raw)) return [];
  const pages: AppPage[] = [];
  for (const entry of raw) {
    const row = asRecord(entry);
    if (!isAppPageId(row.id) || typeof row.title !== "string") continue;
    const rawItems = Array.isArray(row.items) ? row.items : [];
    const items: PageItem[] = [];
    for (const candidate of rawItems) {
      const parsed = readPageItem(candidate);
      if (parsed) items.push(parsed);
    }
    pages.push({
      id: row.id,
      title: row.title,
      ...(typeof row.icon === "string" && row.icon ? { icon: row.icon } : {}),
      onMenu: row.onMenu === true,
      items,
    });
  }
  return pages;
}

export async function listAppPages(gateway: Pick<GatewayClient, "request">): Promise<AppPage[]> {
  const res = await gateway.request(APPS_PAGES_LIST, {});
  if (!res.ok) {
    throw new Error(res.error?.message || "Arc could not load the pages.");
  }
  return readAppPages(res.payload);
}
