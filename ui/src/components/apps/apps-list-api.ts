import type { GatewayClient } from "@/gateway/client";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { APPS_PLACEMENTS } from "./apps-registry-api";

/**
 * The Apps page's calls: `apps.list` for every app, `apps.placements` for which are on the menu, and `apps.place` or
 * `apps.unplace` (always the `page` place) for the switch. Thin, as `teamsApi.ts` is: one request each, the answer
 * read once here (`runtime/src/apps/rpc.ts` and `service.ts` own the shapes). All are the operator's own calls.
 */

export const APPS_LIST = "apps.list";
export const APPS_PLACE = "apps.place";
export const APPS_UNPLACE = "apps.unplace";

/** The runtime's cap on `projectIds` in one `apps.list`. */
const MAX_PROJECT_IDS = 50;

export type AppListRef = { source: "arc"; name: string } | { source: "project"; projectId: string; name: string };

/** One app as the list draws it: one that reads (a manifest's words) or one that does not (what is wrong). */
export type AppListRow =
  | { ok: true; key: string; ref: AppListRef; title: string; description: string; places: string[] }
  | { ok: false; key: string; ref: AppListRef; problems: string[] };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function readRef(value: unknown): AppListRef | null {
  const ref = record(value);
  if (typeof ref.name !== "string") return null;
  if (ref.source === "arc") return { source: "arc", name: ref.name };
  if (ref.source === "project" && typeof ref.projectId === "string" && ref.projectId) {
    return { source: "project", projectId: ref.projectId, name: ref.name };
  }
  return null;
}

/** The rows of an `apps.list` answer, in the order given (Arc's own first, then each project's). */
export function readAppListRows(payload: unknown): AppListRow[] {
  const apps = record(payload).apps;
  if (!Array.isArray(apps)) return [];
  const rows: AppListRow[] = [];
  for (const entry of apps) {
    const row = record(entry);
    const ref = readRef(row.ref);
    const key = text(row.key);
    if (!ref || !key) continue;
    if (row.ok === true) {
      const manifest = record(row.manifest);
      rows.push({
        ok: true,
        key,
        ref,
        title: text(manifest.title) || ref.name,
        description: text(manifest.description),
        places: Array.isArray(manifest.places) ? manifest.places.filter((place): place is string => typeof place === "string") : [],
      });
    } else {
      const problems = Array.isArray(row.problems) ? row.problems.filter((problem): problem is string => typeof problem === "string") : [];
      rows.push({ ok: false, key, ref, problems });
    }
  }
  return rows;
}

/**
 * The keys of the apps placed as Pages, from an `apps.placements`, `apps.place` or `apps.unplace` answer (all three
 * carry `placements`). An app that has gone is not on anyone's menu.
 */
export function readMenuKeys(payload: unknown): string[] {
  const pages = record(record(payload).placements).page;
  if (!Array.isArray(pages)) return [];
  const keys: string[] = [];
  for (const entry of pages) {
    const row = record(entry);
    if (typeof row.key === "string" && row.key && row.missing !== true) keys.push(row.key);
  }
  return keys;
}

/**
 * The projects whose apps the page reads beside Arc's own: the project on screen, or every project in All projects.
 * With Projects off there is only the Default Project, where an agent's apps are kept.
 */
export function projectIdsToRead(scope: {
  enabled: boolean;
  allProjects: boolean;
  scopeProjectId: string | undefined;
  projects: ReadonlyArray<{ id: string }>;
}): string[] {
  if (scope.scopeProjectId) return [scope.scopeProjectId];
  if (!scope.enabled) return [DEFAULT_PROJECT_ID];
  return scope.allProjects ? scope.projects.map((project) => project.id).slice(0, MAX_PROJECT_IDS) : [];
}

/** A refusal or a failed call, with the sentence to show. */
export class AppsRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppsRequestError";
  }
}

/** One call; a failed frame, or an answer `{ ok: false, message }`, is thrown with the runtime's own sentence. */
async function call(gateway: Pick<GatewayClient, "request">, method: string, params: Record<string, unknown>): Promise<unknown> {
  const res = await gateway.request(method, params);
  const payload = record(res.payload);
  if (!res.ok) throw new AppsRequestError(res.error?.message || "Arc could not read or change the apps.");
  if (payload.ok === false) throw new AppsRequestError(text(payload.message) || "Arc could not change the apps.");
  return res.payload;
}

export async function listAppRows(gateway: Pick<GatewayClient, "request">, projectIds: readonly string[]): Promise<AppListRow[]> {
  return readAppListRows(await call(gateway, APPS_LIST, { projectIds }));
}

export async function listMenuKeys(gateway: Pick<GatewayClient, "request">): Promise<string[]> {
  return readMenuKeys(await call(gateway, APPS_PLACEMENTS, {}));
}

/** Puts the app on the menu, or takes it off: the `page` place only, so an app placed elsewhere stays there. Answers the menu's keys. */
export async function setAppOnMenu(gateway: Pick<GatewayClient, "request">, ref: AppListRef, on: boolean): Promise<string[]> {
  return readMenuKeys(await call(gateway, on ? APPS_PLACE : APPS_UNPLACE, { ref, place: "page" }));
}
