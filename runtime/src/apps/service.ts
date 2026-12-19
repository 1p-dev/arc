/**
 * The one way Arc apps and their placements are read and changed, shared by the gateway methods (`rpc.ts`) and the
 * agent's `apps` tool. Every write that changes something emits `apps.changed`, and one that changes nothing emits
 * nothing; removing an app also takes it out of every place and ends its open sessions. A confirmed remove's outcome is logged here, once, for
 * both callers (`apps-log.ts`). Who may call each action is the caller's check (method scopes, the tool's turn,
 * profile and workspace checks).
 */

import { lstat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import type { AppWriteFailure } from "./app-files.js";
import { APP_REMOVE_REFUSED_EVT, APP_REMOVED_EVT, appsLog, type AppsLog } from "./apps-log.js";
import { emitAppsChanged } from "./events.js";
import {
  DEFAULT_APP_ROOTS,
  resolveAppDirFromRoot,
  resolveAppsRoot,
  type AppRoots,
  type AppsFolderFailure,
  type AppsRoot,
} from "./folders.js";
import { APP_ENTRY_FILE, APP_MANIFEST_FILE } from "./manifest.js";
import {
  fillMissingPageTitles,
  placeApp,
  placementsEqual,
  placesOf,
  readAppPlacements,
  REF_APP_PLACES,
  singleAppPageRef,
  unplaceApp,
  updateAppPlacements,
  type AppPlacements,
  type PlaceResult,
} from "./placements.js";
import { getApp, listApps } from "./registry.js";
import { appRefKey, emptyPlaceLists, type AppEntry, type AppPlace, type AppRef } from "./types.js";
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

  /** Resolves manifest titles for any app refs that may need title filling when writing v2 placements. */
  async function resolvePageTitles(
    stored: AppPlacements,
    extraRefs: readonly AppRef[] = [],
    knownTitles?: ReadonlyMap<string, string>,
  ): Promise<Map<string, string>> {
    const titles = new Map<string, string>(knownTitles);
    const needed = new Map<string, AppRef>();
    for (const page of stored.page) {
      if (page.title.trim().length > 0 && page.items.every((item) => item.title.trim().length > 0)) {
        continue;
      }
      for (const item of page.items) {
        if (item.what.kind === "app") {
          const key = appRefKey(item.what.ref);
          if (!titles.has(key)) {
            needed.set(key, item.what.ref);
          }
        }
      }
    }
    for (const ref of extraRefs) {
      const key = appRefKey(ref);
      if (!titles.has(key)) {
        needed.set(key, ref);
      }
    }
    await Promise.all(
      [...needed.entries()].map(async ([key, ref]) => {
        const entry = await getApp(ref, roots).catch(() => null);
        if (entry?.ok) {
          titles.set(key, entry.manifest.title);
        }
      }),
    );
    return titles;
  }

  /** Writes the placements `change` answers, and emits only when they differ from what was stored. */
  async function changePlacements<R extends { ok: boolean; placements?: AppPlacements }>(
    change: (current: AppPlacements) => R,
    opts?: { extraRefs?: readonly AppRef[]; knownTitles?: ReadonlyMap<string, string> },
  ): Promise<R> {
    const titles = await resolvePageTitles(readAppPlacements(db()), opts?.extraRefs, opts?.knownTitles);
    const resolveTitle = (ref: AppRef) => titles.get(appRefKey(ref));
    let changed = false;
    const result = updateAppPlacements(
      (current) => {
        const next = change(current);
        changed =
          next.ok &&
          next.placements !== undefined &&
          !placementsEqual(
            fillMissingPageTitles(current, resolveTitle),
            fillMissingPageTitles(next.placements, resolveTitle),
          );
        return next;
      },
      db(),
      { resolveTitle },
    );
    if (changed) {
      emitAppsChanged();
    }
    return result;
  }

  type CachedAppView = {
    dir: string;
    manifestSig: string;
    entrySig: string;
    entry: AppEntry;
  };
  const appViewCache = new Map<string, CachedAppView>();

  function invalidateAppCache(ref: AppRef): void {
    appViewCache.delete(appRefKey(ref));
  }

  async function regularFileSig(filePath: string): Promise<string | null> {
    try {
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        return null;
      }
      return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
    } catch {
      return null;
    }
  }

  type RootLookupResult = { ok: true; root: AppsRoot } | AppsFolderFailure;

  async function readPlacedEntry(
    ref: AppRef,
    rootResult: RootLookupResult,
    memoizedRoots: AppRoots,
  ): Promise<AppEntry | null> {
    const key = appRefKey(ref);
    if (!rootResult.ok) {
      appViewCache.delete(key);
      return rootResult.code === "not_found" || rootResult.code === "no_project_workspace"
        ? null
        : { ref, key, ok: false, problems: [rootResult.message] };
    }
    const dirResult = await resolveAppDirFromRoot(rootResult.root, ref.name).catch(() => null);
    if (!dirResult) {
      appViewCache.delete(key);
      return null;
    }
    if (!dirResult.ok) {
      appViewCache.delete(key);
      return dirResult.code === "not_found" || dirResult.code === "invalid_name"
        ? null
        : { ref, key, ok: false, problems: [dirResult.message] };
    }
    const [manifestSig, entrySig] = await Promise.all([
      regularFileSig(path.join(dirResult.dir, APP_MANIFEST_FILE)),
      regularFileSig(path.join(dirResult.dir, APP_ENTRY_FILE)),
    ]);
    if (manifestSig && entrySig) {
      const cached = appViewCache.get(key);
      if (
        cached &&
        cached.dir === dirResult.dir &&
        cached.manifestSig === manifestSig &&
        cached.entrySig === entrySig
      ) {
        return cached.entry;
      }
    } else {
      appViewCache.delete(key);
    }
    const entry = await getApp(ref, memoizedRoots).catch(() => null);
    if (entry?.ok && manifestSig && entrySig) {
      appViewCache.set(key, { dir: dirResult.dir, manifestSig, entrySig, entry });
    } else {
      appViewCache.delete(key);
    }
    return entry;
  }

  function rootKeyOf(ref: AppRef): string {
    return ref.source === "arc" ? "arc" : `project:${ref.projectId}`;
  }

  async function view(stored: AppPlacements): Promise<PlacementsView> {
    // Deduplicate roots (one projectWorkspace/resolveAppsRoot per unique
    // project/arc, shared with cold getApp misses too) and unique refs across
    // places, then read all placed apps in parallel with stat caching.
    const uniqueRefs = new Map<string, AppRef>();
    const rootReps = new Map<string, AppRef>();
    const addRef = (ref: AppRef) => {
      const key = appRefKey(ref);
      if (!uniqueRefs.has(key)) {
        uniqueRefs.set(key, ref);
      }
      const rk = rootKeyOf(ref);
      if (!rootReps.has(rk)) {
        rootReps.set(rk, ref);
      }
    };
    const pageRefs: AppRef[] = [];
    for (const page of stored.page) {
      if (!page.onMenu) {
        continue;
      }
      const ref = singleAppPageRef(page);
      if (ref) {
        pageRefs.push(ref);
        addRef(ref);
      }
    }
    for (const place of REF_APP_PLACES) {
      for (const ref of stored[place]) {
        addRef(ref);
      }
    }

    const projectWorkspaceMemo = new Map<string, Promise<Awaited<ReturnType<AppRoots["projectWorkspace"]>>>>();
    const memoizedRoots: AppRoots = {
      arcDir: roots.arcDir,
      projectWorkspace: (projectId: string) => {
        let pending = projectWorkspaceMemo.get(projectId);
        if (!pending) {
          pending = roots.projectWorkspace(projectId);
          projectWorkspaceMemo.set(projectId, pending);
        }
        return pending;
      },
    };

    const resolvedRoots = new Map<string, RootLookupResult>();
    await Promise.all(
      [...rootReps.entries()].map(async ([rk, rep]) => {
        const res: RootLookupResult = await resolveAppsRoot(rep, memoizedRoots).catch(() => ({
          ok: false as const,
          code: "not_found" as const,
          message: "There is no apps folder.",
        }));
        resolvedRoots.set(rk, res);
      }),
    );

    const entriesByKey = new Map<string, AppEntry | null>();
    await Promise.all(
      [...uniqueRefs.entries()].map(async ([key, ref]) => {
        const rootResult = resolvedRoots.get(rootKeyOf(ref)) ?? {
          ok: false as const,
          code: "not_found" as const,
          message: "There is no apps folder.",
        };
        const entry = await readPlacedEntry(ref, rootResult, memoizedRoots);
        entriesByKey.set(key, entry);
      }),
    );

    const out: PlacementsView = emptyPlaceLists<PlacedApp>();
    const toPlaced = (ref: AppRef): PlacedApp => {
      const key = appRefKey(ref);
      const entry = entriesByKey.get(key) ?? null;
      return {
        ref,
        key,
        title: entry?.ok ? entry.manifest.title : ref.name,
        missing: entry === null,
        ...(entry && !entry.ok ? { problems: entry.problems } : {}),
      };
    };
    for (const ref of pageRefs) {
      out.page.push(toPlaced(ref));
    }
    for (const place of REF_APP_PLACES) {
      for (const ref of stored[place]) {
        out[place].push(toPlaced(ref));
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
        invalidateAppCache(result.ref);
        emitAppsChanged();
      }
      return result;
    },
    async copy(params) {
      const result = await copyApp(params, roots);
      if (result.ok) {
        invalidateAppCache(result.ref);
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
        invalidateAppCache(params.ref);
        // An open copy of the app ends with its folder: its credential goes, and that closes its sockets.
        sessions().revokeForApp(params.ref);
        const titles = await resolvePageTitles(readAppPlacements(db()));
        updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, { ref: params.ref }) }), db(), {
          resolveTitle: (ref) => titles.get(appRefKey(ref)),
        });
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
      const knownTitles = new Map<string, string>([[appRefKey(params.ref), entry.manifest.title]]);
      const result: PlaceResult = await changePlacements((current) => placeApp(current, params), { knownTitles });
      if (!result.ok) {
        return result;
      }
      return { ok: true, placements: await view(result.placements) };
    },
    async unplace(params) {
      const result = await changePlacements((current) => ({ ok: true, placements: unplaceApp(current, params) }));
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
