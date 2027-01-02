import { AppsRequestError } from "@/components/apps/apps-list-api";
import type { GatewayClient } from "@/gateway/client";
import { isIgnoredBuiltIn, type AppRailChange, type SavedRailEntry } from "./app-rail-order";
import { appRailEntryKey, type AppRailEntryKind, type AppRailZone } from "./app-rail-types";

/** The rail's saved order at the runtime (`runtime/src/apps/rail.ts` has the shape and the rules). */
export const APPS_RAIL_GET = "apps.rail.get";
export const APPS_RAIL_UPDATE = "apps.rail.update";

type Requests = Pick<GatewayClient, "request">;

const KINDS: ReadonlySet<unknown> = new Set<AppRailEntryKind>(["builtin", "project", "page", "chat", "agent"]);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readZone(value: unknown): AppRailZone | undefined {
  return value === "top" || value === "bottom" ? value : undefined;
}

/** Parses `{ entries }`, dropping malformed lines, repeats, and retired or fixed built-ins. */
export function readSavedRail(payload: unknown): SavedRailEntry[] {
  const { entries } = record(payload);
  if (!Array.isArray(entries)) return [];
  const saved = new Map<string, SavedRailEntry>();
  for (const raw of entries) {
    const { kind, ref, zone, hidden } = record(raw);
    if (!KINDS.has(kind) || typeof ref !== "string" || !ref) continue;
    if (kind === "builtin" && isIgnoredBuiltIn(ref)) continue;
    const parsedZone = readZone(zone);
    const entry: SavedRailEntry = {
      kind: kind as AppRailEntryKind,
      ref,
      ...(parsedZone ? { zone: parsedZone } : {}),
      ...(hidden === true ? { hidden: true } : {}),
    };
    const key = appRailEntryKey(entry);
    if (!saved.has(key)) saved.set(key, entry);
  }
  return [...saved.values()];
}

async function call(gateway: Requests, method: string, params: Record<string, unknown>): Promise<SavedRailEntry[]> {
  const res = await gateway.request(method, params);
  const payload = record(res.payload);
  if (!res.ok) throw new AppsRequestError(res.error?.message || "Could not read or save the order.");
  // A refusal says why in words made to be shown.
  if (payload.ok === false) {
    throw new AppsRequestError(
      typeof payload.message === "string" && payload.message ? payload.message : "Could not save the order.",
    );
  }
  return readSavedRail(payload);
}

export function fetchSavedRail(gateway: Requests): Promise<SavedRailEntry[]> {
  return call(gateway, APPS_RAIL_GET, {});
}

/**
 * Makes one change and answers the order after it. Adding or removing a project also pins or unpins it, and a page goes
 * on or off the menu, all in this one call.
 */
export function saveRailChange(gateway: Requests, { op, entry, zone, before }: AppRailChange): Promise<SavedRailEntry[]> {
  return call(gateway, APPS_RAIL_UPDATE, {
    op,
    kind: entry.kind,
    ref: entry.ref,
    ...(zone ? { zone } : {}),
    ...(before ? { before: { kind: before.kind, ref: before.ref } } : {}),
  });
}
