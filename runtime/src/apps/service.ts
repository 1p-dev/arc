/**
 * The one way Arc apps and their placements are read and changed, shared by the gateway methods (`rpc.ts`) and the
 * agent's `apps` tool. Every write that changes something emits `apps.changed`; removing an app also takes it out of
 * every place. Who may call each action is the caller's check (method scopes, the tool's turn and workspace checks).
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { emitAppsChanged } from "./events.js";
import { DEFAULT_APP_ROOTS, type AppRoots } from "./folders.js";
import {
  placeApp,
  placesOf,
  readAppPlacements,
  unplaceApp,
  updateAppPlacements,
  type AppPlacements,
  type PlaceResult,
} from "./placements.js";
import { getApp, listApps } from "./registry.js";
import { APP_PLACES, appRefKey, emptyPlaceLists, type AppEntry, type AppPlace, type AppRef } from "./types.js";
import { addApp, copyApp, removeAppFolder, type AppWriteFailure, type RemovePlan } from "./write.js";

export type PlacedApp = { ref: AppRef; key: string; title: string; missing: boolean; problems?: string[] };
export type PlacementsView = Record<AppPlace, PlacedApp[]>;

export type AppsRefusal = { ok: false; code: string; message: string };

export type AppsService = {
  list(params: { projectIds?: readonly string[] }): Promise<AppEntry[]>;
  get(ref: AppRef): Promise<AppEntry | null>;
  add(params: { projectId: string; name: unknown; files: unknown }): Promise<{ ok: true; ref: AppRef } | AppWriteFailure>;
  copy(params: { from: AppRef; projectId: string; name?: unknown }): Promise<{ ok: true; ref: AppRef } | AppWriteFailure>;
  remove(params: {
    ref: AppRef;
    confirm: boolean;
  }): Promise<{ ok: true; removed: boolean; plan: RemovePlan; places: AppPlace[] } | AppWriteFailure>;
  place(params: {
    ref: AppRef;
    place: AppPlace;
    position?: number;
    replaces?: AppRef;
  }): Promise<{ ok: true; placements: PlacementsView } | AppsRefusal>;
  unplace(params: { ref: AppRef; place?: AppPlace }): Promise<{ ok: true; placements: PlacementsView }>;
  placements(): Promise<PlacementsView>;
};

export function createAppsService(
  deps: { roots?: AppRoots; db?: () => DatabaseSync } = {},
): AppsService {
  const roots = deps.roots ?? DEFAULT_APP_ROOTS;
  const db = deps.db ?? (() => getPlayerOneDb());

  async function view(stored: AppPlacements): Promise<PlacementsView> {
    const out: PlacementsView = emptyPlaceLists<PlacedApp>();
    for (const place of APP_PLACES) {
      for (const ref of stored[place]) {
        const entry = await getApp(ref, roots).catch(() => null);
        out[place].push({
          ref,
          key: appRefKey(ref),
          title: entry?.ok ? entry.manifest.title : ref.name,
          missing: entry === null,
          ...(entry && !entry.ok ? { problems: entry.problems } : {}),
        });
      }
    }
    return out;
  }

  const service: AppsService = {
    list: (params) => listApps(params, roots),
    get: (ref) => getApp(ref, roots),
    async add(params) {
      const result = await addApp(params, roots);
      if (result.ok) {
        emitAppsChanged();
      }
      return result;
    },
    async copy(params) {
      const result = await copyApp(params, roots);
      if (result.ok) {
        emitAppsChanged();
      }
      return result;
    },
    async remove(params) {
      const places = placesOf(readAppPlacements(db()), params.ref);
      const result = await removeAppFolder(params, roots);
      if (!result.ok) {
        return result;
      }
      if (result.removed) {
        updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, { ref: params.ref }) }), db());
        emitAppsChanged();
      }
      return { ...result, places };
    },
    async place(params) {
      const entry = await getApp(params.ref, roots);
      if (!entry) {
        return { ok: false, code: "not_found", message: `There is no app ${appRefKey(params.ref)}.` };
      }
      if (!entry.ok) {
        return { ok: false, code: "invalid_app", message: `The app does not read: ${entry.problems.join("; ")}` };
      }
      if (!entry.manifest.places.includes(params.place)) {
        return {
          ok: false,
          code: "place_not_listed",
          message: `This app lists only ${entry.manifest.places.join(", ")} in its manifest's places.`,
        };
      }
      const result: PlaceResult = updateAppPlacements((current) => placeApp(current, params), db());
      if (!result.ok) {
        return result;
      }
      emitAppsChanged();
      return { ok: true, placements: await view(result.placements) };
    },
    async unplace(params) {
      const result = updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, params) }), db());
      emitAppsChanged();
      return { ok: true, placements: await view(result.placements) };
    },
    placements: async () => view(readAppPlacements(db())),
  };
  return service;
}

let shared: AppsService | null = null;

export function getAppsService(): AppsService {
  shared ??= createAppsService();
  return shared;
}
