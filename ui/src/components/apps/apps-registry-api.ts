import { appAddress, isAppName, isAppProjectId, type AppAddress } from "@/lib/app-routes";
import { AppSessionError, type UiRequest } from "./app-session";

/**
 * The page's reads of the apps registry: `apps.get` for the app a page opens, and `apps.placements` for the menu's
 * app pages. Thin: one request each, the answer read once here (`runtime/src/apps/rpc.ts` and `service.ts` own the
 * shapes). Both are the operator's own calls, on the page's own connection.
 */

export const APPS_GET = "apps.get";
export const APPS_PLACEMENTS = "apps.placements";
export const APPS_CHANGED_EVENT = "apps.changed";

export type ArcAppView = { name: string; title: string; description: string; places: string[]; revision?: string };

/** One of Arc's own apps, read for its page; thrown with the sentence to show when it cannot open. */
export async function getArcApp(uiRequest: UiRequest, name: string): Promise<ArcAppView> {
  return getApp(uiRequest, appAddress(name));
}

/** An app of this installation, Arc's own or a project's (A-1126-04), read for where it opens; thrown as `getArcApp`. */
export async function getApp(uiRequest: UiRequest, address: AppAddress): Promise<ArcAppView> {
  const name = address.name;
  const res = await uiRequest(APPS_GET, { ref: address });
  const payload = (res.payload ?? {}) as { ok?: unknown; message?: unknown; app?: Record<string, unknown> };
  if (!res.ok || payload.ok === false || !payload.app) {
    const message = typeof payload.message === "string" ? payload.message : (res.error?.message ?? "There is no such app.");
    throw new AppSessionError(message, "not_found");
  }
  const manifest = payload.app.ok === true ? (payload.app.manifest as Record<string, unknown> | undefined) : undefined;
  if (!manifest) throw new AppSessionError("This app cannot open: its app.json has problems.", "problems");
  return {
    name,
    title: typeof manifest.title === "string" ? manifest.title : name,
    description: typeof manifest.description === "string" ? manifest.description : "",
    places: Array.isArray(manifest.places) ? manifest.places.filter((place): place is string => typeof place === "string") : [],
    ...(typeof payload.app.revision === "string" ? { revision: payload.app.revision } : {}),
  };
}

export type PlacedAppPage = { name: string; title: string; projectId?: string };

/**
 * The apps the operator placed as Pages that this page can open: this installation's own, Arc's and a project's
 * (A-1126-04), present and reading. One that has gone or fails to read has no page to open, so it gets no menu row.
 */
export function readPlacedAppPages(payload: unknown): PlacedAppPage[] {
  const pages = (payload as { placements?: { page?: unknown } } | null)?.placements?.page;
  if (!Array.isArray(pages)) return [];
  const out: PlacedAppPage[] = [];
  for (const row of pages as Array<Record<string, unknown>>) {
    const ref = row?.ref as { source?: unknown; name?: unknown; projectId?: unknown } | undefined;
    if (!ref || !isAppName(ref.name) || row.missing === true || Array.isArray(row.problems)) continue;
    const project = ref.source === "project" && isAppProjectId(ref.projectId) ? { projectId: ref.projectId } : null;
    if (ref.source !== "arc" && !project) continue;
    out.push({ name: ref.name, title: typeof row.title === "string" && row.title ? row.title : ref.name, ...project });
  }
  return out;
}
