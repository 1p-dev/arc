import type { GatewayClient } from "@/gateway/client";
import { AppsRequestError } from "@/components/apps/apps-list-api";
import { isAppName, isAppProjectId, type AppAddress } from "@/lib/app-routes";
import type { AppPage, PageItem, PageItemScope, PageItemWhat } from "./page-types";

/**
 * Configurable pages RPC client (`apps.pages.list|create|update|delete|reset`) and standalone window URLs.
 * Every call returns the full page set so callers never patch a stale copy.
 */

export const APPS_PAGES_LIST = "apps.pages.list";
export const APPS_PAGES_CREATE = "apps.pages.create";
export const APPS_PAGES_UPDATE = "apps.pages.update";
export const APPS_PAGES_DELETE = "apps.pages.delete";
export const APPS_PAGES_RESET = "apps.pages.reset";

export type CreateAppPageParams = {
  id?: string;
  title: string;
  icon?: string;
  onMenu?: boolean;
  items?: PageItem[];
};

export type UpdateAppPageParams = {
  id: string;
  title?: string;
  icon?: string | null;
  onMenu?: boolean;
  items?: PageItem[];
};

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

/** Whether a pathname is a standalone configurable-page window (`/pages/window/<pageId>` or `/pages/window/<pageId>/<itemId>`). */
export function isPageWindowPath(pathname: string): boolean {
  return pathname === "/pages/window" || pathname.startsWith("/pages/window/");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function readAppRef(value: unknown): AppAddress | null {
  const ref = record(value);
  if (!isAppName(ref.name)) return null;
  if (ref.source === "arc") return { source: "arc", name: ref.name };
  if (ref.source === "project" && isAppProjectId(ref.projectId)) {
    return { source: "project", projectId: ref.projectId, name: ref.name };
  }
  return null;
}

function readPageItemWhat(value: unknown): PageItemWhat | null {
  const what = record(value);
  if (what.kind === "arc" && (what.page === "board" || what.page === "dashboard")) {
    return { kind: "arc", page: what.page };
  }
  if (what.kind === "app") {
    const ref = readAppRef(what.ref);
    if (!ref) return null;
    if (what.view !== undefined) {
      if (!isAppPageId(what.view)) return null;
      return { kind: "app", ref, view: what.view };
    }
    return { kind: "app", ref };
  }
  return null;
}

function readPageItem(value: unknown): PageItem | null {
  const item = record(value);
  const id = text(item.id);
  const title = text(item.title).trim();
  const scope: PageItemScope | null = item.scope === "project" || item.scope === "site" ? item.scope : null;
  const what = readPageItemWhat(item.what);
  if (!isAppPageId(id) || !title || !scope || !what) return null;
  return { id, title, scope, what };
}

/** Parses `{ pages: AppPage[] }` defensively, dropping malformed entries alone. */
export function readAppPages(payload: unknown): AppPage[] {
  const rawPages = record(payload).pages;
  if (!Array.isArray(rawPages)) return [];
  const out: AppPage[] = [];
  const seenIds = new Set<string>();
  for (const entry of rawPages) {
    const page = record(entry);
    const id = text(page.id);
    const title = text(page.title).trim();
    if (!isAppPageId(id) || !title || typeof page.onMenu !== "boolean" || seenIds.has(id)) {
      continue;
    }
    const items: PageItem[] = [];
    const seenItems = new Set<string>();
    if (Array.isArray(page.items)) {
      for (const rawItem of page.items) {
        const parsed = readPageItem(rawItem);
        if (parsed && !seenItems.has(parsed.id)) {
          seenItems.add(parsed.id);
          items.push(parsed);
        }
      }
    }
    seenIds.add(id);
    const icon = typeof page.icon === "string" && page.icon.trim() ? page.icon : undefined;
    out.push({
      id,
      title,
      ...(icon ? { icon } : {}),
      onMenu: page.onMenu,
      items,
    });
  }
  return out;
}

async function call(
  gateway: Pick<GatewayClient, "request">,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const res = await gateway.request(method, params);
  const payload = record(res.payload);
  if (!res.ok) {
    throw new AppsRequestError(res.error?.message || "Arc could not read or change the pages.");
  }
  if (payload.ok === false) {
    throw new AppsRequestError(text(payload.message) || "Arc could not change the pages.");
  }
  return res.payload;
}

export async function listAppPages(gateway: Pick<GatewayClient, "request">): Promise<AppPage[]> {
  return readAppPages(await call(gateway, APPS_PAGES_LIST, {}));
}

export async function createAppPage(
  gateway: Pick<GatewayClient, "request">,
  params: CreateAppPageParams,
): Promise<AppPage[]> {
  return readAppPages(await call(gateway, APPS_PAGES_CREATE, params));
}

export async function updateAppPage(
  gateway: Pick<GatewayClient, "request">,
  params: UpdateAppPageParams,
): Promise<AppPage[]> {
  return readAppPages(await call(gateway, APPS_PAGES_UPDATE, params));
}

export async function deleteAppPage(
  gateway: Pick<GatewayClient, "request">,
  id: string,
): Promise<AppPage[]> {
  return readAppPages(await call(gateway, APPS_PAGES_DELETE, { id }));
}

export async function resetAppPage(
  gateway: Pick<GatewayClient, "request">,
  id?: "dashboard",
): Promise<AppPage[]> {
  return readAppPages(await call(gateway, APPS_PAGES_RESET, id ? { id } : {}));
}
