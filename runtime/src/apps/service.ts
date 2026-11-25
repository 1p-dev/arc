/**
 * The one way Arc apps and their placements are read and changed, shared by the gateway methods (`rpc.ts`) and the
 * agent's `apps` tool. Every write that changes something emits `apps.changed`, and one that changes nothing emits
 * nothing; removing an app also takes it out of every place and ends its open sessions. A confirmed remove's outcome is logged here, once, for
 * both callers (`apps-log.ts`). Who may call each action is the caller's check (method scopes, the tool's turn,
 * profile and workspace checks).
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import type { AppWriteFailure } from "./app-files.js";
import { APP_REMOVE_REFUSED_EVT, APP_REMOVED_EVT, appsLog, type AppsLog } from "./apps-log.js";
import { emitAppsChanged } from "./events.js";
import { DEFAULT_APP_ROOTS, type AppRoots } from "./folders.js";
import {
  placeApp,
  placementsEqual,
  placesOf,
  readAppPlacements,
  unplaceApp,
  updateAppPlacements,
  type AppPlacements,
  type PlaceResult,
} from "./placements.js";
import { getApp, listApps } from "./registry.js";
import { APP_PLACES, appRefKey, emptyPlaceLists, type AppEntry, type AppPlace, type AppRef } from "./types.js";
import { addApp, copyApp, removeAppFolder, type RemovePlan } from "./write.js";

export type PlacedApp = { ref: AppRef; key: string; title: string; missing: boolean; problems?: string[] };
export type PlacementsView = Record<AppPlace, PlacedApp[]>;

export type AppsRefusal = { ok: false; code: string; message: string };

/** Function-typed members, not methods: a caller or a test holds one apart from the object (`unbound-method`). */
export type AppsService = {
  list: (params: { projectIds?: readonly string[] }) => Promise<AppEntry[]>;
  get: (ref: AppRef) => Promise<AppEntry | null>;
  add: (params: {
    projectId: string;
    name: unknown;
    files: unknown;
  }) => Promise<{ ok: true; ref: AppRef } | AppWriteFailure>;
  copy: (params: {
    from: AppRef;
    projectId: string;
    name?: unknown;
  }) => Promise<{ ok: true; ref: AppRef } | AppWriteFailure>;
  remove: (params: {
    ref: AppRef;
    confirm: boolean;
  }) => Promise<{ ok: true; removed: boolean; plan: RemovePlan; places: AppPlace[] } | AppWriteFailure>;
  place: (params: {
    ref: AppRef;
    place: AppPlace;
    position?: number;
    replaces?: AppRef;
  }) => Promise<{ ok: true; placements: PlacementsView } | AppsRefusal>;
  unplace: (params: { ref: AppRef; place?: AppPlace }) => Promise<{ ok: true; placements: PlacementsView }>;
  placements: () => Promise<PlacementsView>;
};

export function createAppsService(
  deps: { roots?: AppRoots; db?: () => DatabaseSync; log?: AppsLog; sessions?: () => AppCredentialStore } = {},
): AppsService {
  const roots = deps.roots ?? DEFAULT_APP_ROOTS;
  const sessions = deps.sessions ?? getAppCredentialStore;
  const db = deps.db ?? (() => getPlayerOneDb());
  const log = deps.log ?? appsLog();

  /** Writes the placements `change` answers, and emits only when they differ from what was stored. */
  function changePlacements<R extends { ok: boolean; placements?: AppPlacements }>(
    change: (current: AppPlacements) => R,
  ): R {
    let changed = false;
    const result = updateAppPlacements((current) => {
      const next = change(current);
      changed = next.ok && next.placements !== undefined && !placementsEqual(current, next.placements);
      return next;
    }, db());
    if (changed) {
      emitAppsChanged();
    }
    return result;
  }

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
      if (params.confirm) {
        logRemove(log, appRefKey(params.ref), result);
      }
      if (!result.ok) {
        return result;
      }
      if (result.removed) {
        // An open copy of the app ends with its folder: its credential goes, and that closes its sockets.
        sessions().revokeForApp(params.ref);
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
      const result: PlaceResult = changePlacements((current) => placeApp(current, params));
      if (!result.ok) {
        return result;
      }
      return { ok: true, placements: await view(result.placements) };
    },
    async unplace(params) {
      const result = changePlacements((current) => ({ ok: true, placements: unplaceApp(current, params) }));
      return { ok: true, placements: await view(result.placements) };
    },
    placements: async () => view(readAppPlacements(db())),
  };
  return service;
}

/** A confirmed remove's one line: what went, or why it did not. A dry run is routine and has none. */
function logRemove(
  log: AppsLog,
  app: string,
  result: { ok: true; removed: boolean; plan: RemovePlan } | AppWriteFailure,
): void {
  if (result.ok) {
    log.info({ evt: APP_REMOVED_EVT, app, files: result.plan.files, bytes: result.plan.bytes });
    return;
  }
  log.warn({ evt: APP_REMOVE_REFUSED_EVT, app, code: result.code, ...(result.cause ? { cause: result.cause } : {}) });
}

let shared: AppsService | null = null;

export function getAppsService(): AppsService {
  shared ??= createAppsService();
  return shared;
}
