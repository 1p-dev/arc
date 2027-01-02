/**
 * The one way Arc apps and their placements are read and changed, shared by the gateway methods (`rpc.ts`) and the
 * agent's `apps` tool. Every write that changes something emits `apps.changed`, and one that changes nothing emits
 * nothing; removing an app also takes it out of every place and ends its open sessions. A confirmed remove's outcome is logged here, once, for
 * both callers (`apps-log.ts`). Who may call each action is the caller's check (method scopes, the tool's turn,
 * profile and workspace checks).
 */

import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import type { AppWriteFailure } from "./app-files.js";
import { APP_PAGE_SCOPE_SITE_EVT, APP_REMOVE_REFUSED_EVT, APP_REMOVED_EVT, appsLog, type AppsLog } from "./apps-log.js";
import { emitAppsChanged } from "./events.js";
import {
  DEFAULT_APP_ROOTS,
  resolveAppDir,
  resolveAppDirFromRoot,
  resolveAppsRoot,
  type AppRoots,
  type AppsFolderFailure,
  type AppsRoot,
} from "./folders.js";
import { APP_ENTRY_FILE, APP_MANIFEST_FILE } from "./manifest.js";
import {
  DASHBOARD_PAGE_ID,
  defaultDashboardPage,
  fillMissingPageTitles,
  isArcPageId,
  isBuiltInPageId,
  isPageIcon,
  isPageId,
  isPageItemScope,
  isPageTitle,
  newlySiteScopedItems,
  readAppRef,
  singleAppPageRef,
  slugFromPageTitle,
  uniquePageId,
} from "./pages.js";
import {
  placeApp,
  placementsEqual,
  placesOf,
  readAppPages,
  readAppPlacements,
  unplaceApp,
  unwrapExtraPrefs,
  updateAppPages,
  updateAppPlacements,
  type AppPlacements,
  type ExtraPrefsOutcome,
  type PlaceResult,
  type UpdateAppPlacementsOptions,
} from "./placements.js";
import { nextRailPrefsWithStatus, RAIL_PAGES_UNREADABLE_REFUSAL, RAIL_UNREADABLE_REFUSAL } from "./rail-store.js";
import type { RailAddedBy, RailChange, RailSyncChange } from "./rail.js";
import { getApp, listApps } from "./registry.js";
import { clearAppSiteWideConfirm } from "./site-wide-confirm.js";
import {
  APP_PAGE_ITEMS_MAX,
  APP_PAGE_TITLE_MAX_CHARS,
  APP_PAGES_MAX,
  APP_PLACES,
  ARC_PAGE_IDS,
  PAGE_ITEM_SCOPES,
  appRefKey,
  emptyPlaceLists,
  sameAppRef,
  type AppEntry,
  type AppPage,
  type AppPlace,
  type AppRef,
  type PageItem,
  type PageItemWhat,
} from "./types.js";
import { addApp, copyApp, removeAppFolder, type RemovePlan } from "./write.js";

export type PlacedApp = { ref: AppRef; key: string; title: string; missing: boolean; problems?: string[] };
export type PlacementsView = Record<AppPlace, PlacedApp[]>;

export type AppsRefusal = { ok: false; code: string; message: string };

export type PageSiteScopeActor = "operator" | "owner-turn" | "card-allowed-agent";

export type CreatePageParams = {
  id?: unknown;
  title: unknown;
  icon?: unknown;
  onMenu?: unknown;
  items?: unknown;
  /** Who authorized any `scope: "site"` items in this write (for `app-page-scope-site` logging). Default `"operator"`. */
  actor?: PageSiteScopeActor;
  /** Who added the page to the ribbon (`"person"`, `"system"`, or `agent:<id>`). */
  railAddedBy?: RailAddedBy;
};

export type UpdatePageParams = {
  id: unknown;
  title?: unknown;
  icon?: unknown;
  onMenu?: unknown;
  items?: unknown;
  /** Who authorized any `scope: "site"` items in this write (for `app-page-scope-site` logging). Default `"operator"`. */
  actor?: PageSiteScopeActor;
  /** Who added/removed the page on the ribbon when `onMenu` changes. */
  railAddedBy?: RailAddedBy;
  /** Explicit ribbon change from `apps.rail.update` committed in the same `ui_preferences` transaction. */
  railChange?: { change: RailChange; addedBy: RailAddedBy };
};

export type DeletePageParams = {
  id: unknown;
};

export type ResetPageParams = {
  id?: unknown;
};

export type PagesMutationResult = { ok: true; pages: AppPage[] } | AppsRefusal;

/** Function-typed members, not methods: a caller or a test holds one apart from the object (`unbound-method`). */
export type AppsService = {
  list: (params: { projectIds?: readonly string[] }) => Promise<AppEntry[]>;
  get: (ref: AppRef, opts?: { revision?: boolean }) => Promise<AppEntry | null>;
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
    railAddedBy?: RailAddedBy;
  }) => Promise<{ ok: true; placements: PlacementsView } | AppsRefusal>;
  unplace: (params: {
    ref: AppRef;
    place?: AppPlace;
    railAddedBy?: RailAddedBy;
  }) => Promise<{ ok: true; placements: PlacementsView } | AppsRefusal>;
  placements: () => Promise<PlacementsView>;
  listPages: () => Promise<AppPage[]>;
  createPage: (params: CreatePageParams) => Promise<PagesMutationResult>;
  updatePage: (params: UpdatePageParams) => Promise<PagesMutationResult>;
  deletePage: (params: DeletePageParams) => Promise<PagesMutationResult>;
  resetPage: (params?: ResetPageParams) => Promise<PagesMutationResult>;
};

async function appFolderRevision(dir: string, limit = 200): Promise<string | undefined> {
  const files: string[] = [];
  const stack = [""];
  let seen = 0;
  while (stack.length > 0) {
    const prefix = stack.pop()!;
    for (const entry of await readdir(prefix ? path.join(dir, prefix) : dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) {
        continue;
      }
      if (++seen > limit) {
        return undefined;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      (entry.isDirectory() ? stack : entry.isFile() ? files : null)?.push(rel);
    }
  }
  const hash = createHash("sha256");
  for (const rel of files.toSorted()) {
    const stat = await lstat(path.join(dir, rel));
    if (stat.isFile()) {
      hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}\n`);
    }
  }
  return hash.digest("hex").slice(0, 16);
}

export function createAppsService(
  deps: { roots?: AppRoots; db?: () => DatabaseSync; log?: AppsLog; sessions?: () => AppCredentialStore } = {},
): AppsService {
  const roots = deps.roots ?? DEFAULT_APP_ROOTS;
  const sessions = deps.sessions ?? getAppCredentialStore;
  const db = deps.db ?? (() => getPlayerOneDb());
  const log = deps.log ?? appsLog();

  /** Resolves manifest titles for any app refs whose page title is still empty before writing `apps.pages`. */
  async function resolvePageTitles(
    extraRefs: readonly AppRef[] = [],
    knownTitles?: ReadonlyMap<string, string>,
  ): Promise<Map<string, string>> {
    const titles = new Map<string, string>(knownTitles);
    const needed = new Map<string, AppRef>();
    for (const page of readAppPages(db())) {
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

  function removedMenuPageRailChanges(
    filledPages: readonly AppPage[],
    previousPages: readonly AppPage[],
    skipPageId?: string,
  ): RailSyncChange[] {
    const changes: RailSyncChange[] = [];
    for (const prev of previousPages) {
      if (!prev.onMenu || isBuiltInPageId(prev.id) || prev.id === skipPageId) {
        continue;
      }
      const after = filledPages.find((page) => page.id === prev.id);
      if (!after || !after.onMenu) {
        changes.push({ op: "remove", entry: { kind: "page", ref: prev.id } });
      }
    }
    return changes;
  }

  function railExtraPrefs(
    prefs: Parameters<typeof nextRailPrefsWithStatus>[0],
    changes: readonly RailSyncChange[],
    addedBy: RailAddedBy,
    filledPages: readonly AppPage[],
    previousPages?: readonly AppPage[],
  ): ExtraPrefsOutcome {
    const res = nextRailPrefsWithStatus(prefs, changes, addedBy, db(), {
      pages: filledPages,
      ...(previousPages ? { baselinePages: previousPages } : {}),
      log,
    });
    if (res.status === "unreadable") {
      return RAIL_UNREADABLE_REFUSAL;
    }
    if (res.status === "unreadable_pages") {
      return RAIL_PAGES_UNREADABLE_REFUSAL;
    }
    return { ok: true, prefs: res.patch };
  }

  /** Writes the placements `change` answers, and emits only when they or the synced rail differ from what was stored. */
  async function changePlacements<R extends { ok: boolean; placements?: AppPlacements }>(
    change: (current: AppPlacements) => R,
    opts?: {
      extraRefs?: readonly AppRef[];
      knownTitles?: ReadonlyMap<string, string>;
      requireReadablePages?: boolean;
      extraPrefs?: UpdateAppPlacementsOptions["extraPrefs"];
    },
  ): Promise<R> {
    const titles = await resolvePageTitles(opts?.extraRefs, opts?.knownTitles);
    const resolveTitle = (ref: AppRef) => titles.get(appRefKey(ref));
    let changed = false;
    const result = updateAppPlacements(
      (current) => {
        const next = change(current);
        changed = next.ok && next.placements !== undefined && !placementsEqual(current, next.placements);
        return next;
      },
      db(),
      {
        resolveTitle,
        requireReadablePages: opts?.requireReadablePages,
        extraPrefs: opts?.extraPrefs
          ? (prefs, filledPages, previousPages) => {
              const unwrapped = unwrapExtraPrefs(opts.extraPrefs!(prefs, filledPages, previousPages));
              if (!unwrapped.ok) {
                changed = false;
                return unwrapped;
              }
              if (Object.keys(unwrapped.prefs).length > 0) {
                changed = true;
              }
              return unwrapped;
            }
          : undefined,
      },
    );
    if (changed && result.ok) {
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
    for (const place of APP_PLACES) {
      for (const ref of stored[place]) {
        const key = appRefKey(ref);
        if (!uniqueRefs.has(key)) {
          uniqueRefs.set(key, ref);
        }
        const rk = rootKeyOf(ref);
        if (!rootReps.has(rk)) {
          rootReps.set(rk, ref);
        }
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
    for (const place of APP_PLACES) {
      for (const ref of stored[place]) {
        const key = appRefKey(ref);
        const entry = entriesByKey.get(key) ?? null;
        out[place].push({
          ref,
          key,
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
    async get(ref, opts) {
      const entry = await getApp(ref, roots);
      if (!opts?.revision || !entry?.ok || ref.source !== "project") {
        return entry;
      }
      const resolved = await resolveAppDir(ref, roots);
      const revision = resolved.ok ? await appFolderRevision(resolved.dir).catch(() => undefined) : undefined;
      return revision ? { ...entry, revision } : entry;
    },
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
        clearAppSiteWideConfirm(params.ref, { db: db() });
        const titles = await resolvePageTitles();
        updateAppPlacements((current) => ({ ok: true, placements: unplaceApp(current, { ref: params.ref }) }), db(), {
          resolveTitle: (ref) => titles.get(appRefKey(ref)),
          extraPrefs: (prefs, filledPages, previousPages) =>
            nextRailPrefsWithStatus(prefs, removedMenuPageRailChanges(filledPages, previousPages), "system", db(), {
              pages: filledPages,
              baselinePages: previousPages,
              log,
            }).patch,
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
      const railAddedBy: RailAddedBy = params.railAddedBy ?? "person";
      const result: PlaceResult = await changePlacements((current) => placeApp(current, params), {
        knownTitles,
        requireReadablePages: true,
        extraPrefs:
          params.place === "page"
            ? (prefs, filledPages, previousPages) => {
                const replacedPage = params.replaces
                  ? previousPages.find((page) => {
                      if (!page.onMenu || isBuiltInPageId(page.id)) {
                        return false;
                      }
                      const pageRef = singleAppPageRef(page);
                      return pageRef !== null && sameAppRef(pageRef, params.replaces as AppRef);
                    })
                  : undefined;
                const target = filledPages.find((page) => {
                  if (!page.onMenu || isBuiltInPageId(page.id)) {
                    return false;
                  }
                  const pageRef = singleAppPageRef(page);
                  return pageRef !== null && sameAppRef(pageRef, params.ref);
                });
                const replaceInSlot =
                  replacedPage !== undefined && target !== undefined && replacedPage.id !== target.id;
                const changes = removedMenuPageRailChanges(
                  filledPages,
                  previousPages,
                  replaceInSlot ? replacedPage.id : undefined,
                );
                if (replaceInSlot) {
                  changes.push({
                    op: "replace",
                    entry: { kind: "page", ref: target.id },
                    replaces: { kind: "page", ref: replacedPage.id },
                  });
                } else if (target) {
                  changes.push({ op: "add", entry: { kind: "page", ref: target.id } });
                }
                return railExtraPrefs(prefs, changes, railAddedBy, filledPages, previousPages);
              }
            : undefined,
      });
      if (!result.ok) {
        return result;
      }
      return { ok: true, placements: await view(result.placements) };
    },
    async unplace(params) {
      const railAddedBy: RailAddedBy = params.railAddedBy ?? "person";
      const result = await changePlacements<{ ok: true; placements: AppPlacements } | AppsRefusal>(
        (current) => ({ ok: true, placements: unplaceApp(current, params) }),
        {
          requireReadablePages: true,
          extraPrefs:
            !params.place || params.place === "page"
              ? (prefs, filledPages, previousPages) =>
                  railExtraPrefs(
                    prefs,
                    removedMenuPageRailChanges(filledPages, previousPages),
                    railAddedBy,
                    filledPages,
                    previousPages,
                  )
              : undefined,
        },
      );
      if (!result.ok) {
        return result;
      }
      return { ok: true, placements: await view(result.placements) };
    },
    placements: async () => view(readAppPlacements(db())),
    async listPages() {
      const pages = readAppPages(db());
      const needsFill = pages.some(
        (page) => page.title.trim().length === 0 || page.items.some((item) => item.title.trim().length === 0),
      );
      if (!needsFill) {
        return pages;
      }
      const titles = await resolvePageTitles();
      return fillMissingPageTitles(pages, (ref) => titles.get(appRefKey(ref)));
    },
    async createPage(params) {
      if (!isPageTitle(params.title)) {
        return {
          ok: false,
          code: "invalid_title",
          message: `Page title must be 1 to ${APP_PAGE_TITLE_MAX_CHARS} characters on one line.`,
        };
      }
      const title = params.title.trim();
      if (params.id !== undefined && !isPageId(params.id)) {
        return {
          ok: false,
          code: "invalid_id",
          message: "Page id must be a lowercase slug of at most 40 characters.",
        };
      }
      if (params.icon !== undefined && !isPageIcon(params.icon)) {
        return { ok: false, code: "invalid_icon", message: "Page icon must be one of the known icon names." };
      }
      if (params.onMenu !== undefined && typeof params.onMenu !== "boolean") {
        return { ok: false, code: "invalid_page", message: "onMenu must be true or false." };
      }
      let items: PageItem[] = [];
      let knownTitles: Map<string, string> | undefined;
      if (params.items !== undefined) {
        const checked = await validatePageItems(params.items);
        if (!checked.ok) {
          return checked;
        }
        items = checked.items;
        knownTitles = checked.knownTitles;
      }
      const titles = await resolvePageTitles([], knownTitles);
      const explicitId = params.id;
      const icon = params.icon;
      const onMenu = params.onMenu ?? true;
      const actor: PageSiteScopeActor = params.actor ?? "operator";
      const railAddedBy: RailAddedBy = params.railAddedBy ?? (actor === "operator" ? "person" : "system");
      let createdId: string | undefined;
      const result = updateAppPages<PagesMutationResult>(
        (current) => {
          if (current.length >= APP_PAGES_MAX) {
            return {
              ok: false,
              code: "pages_full",
              message: `At most ${APP_PAGES_MAX} pages fit; delete one first.`,
            };
          }
          const seen = new Set(current.map((page) => page.id));
          if (explicitId !== undefined && seen.has(explicitId)) {
            return { ok: false, code: "already_exists", message: `There is already a page "${explicitId}".` };
          }
          const id = explicitId ?? uniquePageId(slugFromPageTitle(title), seen);
          createdId = id;
          const created: AppPage = {
            id,
            title,
            ...(icon !== undefined ? { icon } : {}),
            onMenu,
            items,
          };
          return { ok: true, pages: [...current, created] };
        },
        db(),
        {
          resolveTitle: (ref) => titles.get(appRefKey(ref)),
          extraPrefs: onMenu
            ? (prefs, filledPages, previousPages) =>
                createdId && !isBuiltInPageId(createdId)
                  ? railExtraPrefs(
                      prefs,
                      [{ op: "add", entry: { kind: "page", ref: createdId } }],
                      railAddedBy,
                      filledPages,
                      previousPages,
                    )
                  : {}
            : undefined,
        },
      );
      if (result.ok && createdId) {
        logSiteScopedItems(log, createdId, newlySiteScopedItems(items), actor);
      }
      return result;
    },
    async updatePage(params) {
      if (!isPageId(params.id)) {
        return {
          ok: false,
          code: "invalid_id",
          message: "Page id must be a lowercase slug of at most 40 characters.",
        };
      }
      const id = params.id;
      let nextTitle: string | undefined;
      if (params.title !== undefined) {
        if (!isPageTitle(params.title)) {
          return {
            ok: false,
            code: "invalid_title",
            message: `Page title must be 1 to ${APP_PAGE_TITLE_MAX_CHARS} characters on one line.`,
          };
        }
        nextTitle = params.title.trim();
      }
      if (params.icon !== undefined && params.icon !== null && !isPageIcon(params.icon)) {
        return { ok: false, code: "invalid_icon", message: "Page icon must be one of the known icon names." };
      }
      if (params.onMenu !== undefined) {
        if (typeof params.onMenu !== "boolean") {
          return { ok: false, code: "invalid_page", message: "onMenu must be true or false." };
        }
        if (isBuiltInPageId(id) && !params.onMenu) {
          return { ok: false, code: "built_in_page", message: "The Dashboard page stays on the menu." };
        }
      }
      let nextItems: PageItem[] | undefined;
      let knownTitles: Map<string, string> | undefined;
      if (params.items !== undefined) {
        const checked = await validatePageItems(params.items);
        if (!checked.ok) {
          return checked;
        }
        nextItems = checked.items;
        knownTitles = checked.knownTitles;
      }
      const titles = await resolvePageTitles([], knownTitles);
      const nextIcon = params.icon;
      const nextOnMenu = params.onMenu;
      const actor: PageSiteScopeActor = params.actor ?? "operator";
      const railAddedBy: RailAddedBy = params.railAddedBy ?? (actor === "operator" ? "person" : "system");
      const explicitRailChange = params.railChange;
      let grantedSiteItems: PageItem[] = [];
      let onMenuChangedTo: boolean | undefined;
      const result = updateAppPages<PagesMutationResult>(
        (current) => {
          const index = current.findIndex((page) => page.id === id);
          if (index < 0) {
            return { ok: false, code: "not_found", message: `There is no page "${id}".` };
          }
          const existing = current[index];
          const icon = nextIcon === null ? undefined : nextIcon !== undefined ? nextIcon : existing.icon;
          onMenuChangedTo = nextOnMenu !== undefined && nextOnMenu !== existing.onMenu ? nextOnMenu : undefined;
          const updated: AppPage = {
            id: existing.id,
            title: nextTitle ?? existing.title,
            ...(icon !== undefined ? { icon } : {}),
            onMenu: nextOnMenu ?? existing.onMenu,
            items: nextItems ?? existing.items,
          };
          grantedSiteItems = nextItems !== undefined ? newlySiteScopedItems(nextItems, existing.items) : [];
          return { ok: true, pages: current.map((page, i) => (i === index ? updated : page)) };
        },
        db(),
        {
          resolveTitle: (ref) => titles.get(appRefKey(ref)),
          requireReadablePages: explicitRailChange !== undefined,
          extraPrefs: explicitRailChange
            ? (prefs, filledPages, previousPages) =>
                railExtraPrefs(
                  prefs,
                  [explicitRailChange.change],
                  explicitRailChange.addedBy,
                  filledPages,
                  previousPages,
                )
            : nextOnMenu !== undefined && !isBuiltInPageId(id)
              ? (prefs, filledPages, previousPages) =>
                  onMenuChangedTo !== undefined
                    ? railExtraPrefs(
                        prefs,
                        [{ op: onMenuChangedTo ? "add" : "remove", entry: { kind: "page", ref: id } }],
                        railAddedBy,
                        filledPages,
                        previousPages,
                      )
                    : {}
              : undefined,
        },
      );
      if (result.ok) {
        logSiteScopedItems(log, id, grantedSiteItems, actor);
      }
      return result;
    },
    async deletePage(params) {
      if (!isPageId(params.id)) {
        return {
          ok: false,
          code: "invalid_id",
          message: "Page id must be a lowercase slug of at most 40 characters.",
        };
      }
      const id = params.id;
      if (isBuiltInPageId(id)) {
        return {
          ok: false,
          code: "built_in_page",
          message: "The Dashboard page cannot be deleted. Use reset to restore its default tabs.",
        };
      }
      const titles = await resolvePageTitles();
      return updateAppPages<PagesMutationResult>(
        (current) => {
          if (!current.some((page) => page.id === id)) {
            return { ok: false, code: "not_found", message: `There is no page "${id}".` };
          }
          return { ok: true, pages: current.filter((page) => page.id !== id) };
        },
        db(),
        {
          resolveTitle: (ref) => titles.get(appRefKey(ref)),
          extraPrefs: (prefs, filledPages, previousPages) =>
            nextRailPrefsWithStatus(prefs, [{ op: "remove", entry: { kind: "page", ref: id } }], "system", db(), {
              pages: filledPages,
              baselinePages: previousPages,
              log,
            }).patch,
        },
      );
    },
    async resetPage(params = {}) {
      const targetId = params.id === undefined ? DASHBOARD_PAGE_ID : params.id;
      if (!isPageId(targetId)) {
        return {
          ok: false,
          code: "invalid_id",
          message: "Page id must be a lowercase slug of at most 40 characters.",
        };
      }
      if (targetId !== DASHBOARD_PAGE_ID) {
        return { ok: false, code: "cannot_reset", message: "Only the Dashboard page can be reset." };
      }
      const titles = await resolvePageTitles();
      return updateAppPages<PagesMutationResult>(
        (current) => {
          const fresh = defaultDashboardPage();
          const index = current.findIndex((page) => page.id === DASHBOARD_PAGE_ID);
          const pages = index >= 0 ? current.map((page, i) => (i === index ? fresh : page)) : [fresh, ...current];
          return { ok: true, pages };
        },
        db(),
        { resolveTitle: (ref) => titles.get(appRefKey(ref)) },
      );
    },
  };

  async function validatePageItems(
    rawItems: unknown,
  ): Promise<{ ok: true; items: PageItem[]; knownTitles: Map<string, string> } | AppsRefusal> {
    if (!Array.isArray(rawItems)) {
      return { ok: false, code: "invalid_item", message: "items must be a list of tabs." };
    }
    if (rawItems.length > APP_PAGE_ITEMS_MAX) {
      return {
        ok: false,
        code: "too_many_items",
        message: `At most ${APP_PAGE_ITEMS_MAX} tabs fit on one page.`,
      };
    }
    const items: PageItem[] = [];
    const seenIds = new Set<string>();
    const appRefs = new Map<string, AppRef>();

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        return {
          ok: false,
          code: "invalid_item",
          message: "Each tab must be an object with id, title, scope and what.",
        };
      }
      const record = rawItem as Record<string, unknown>;
      if (!isPageId(record.id)) {
        return {
          ok: false,
          code: "invalid_id",
          message: "Each tab id must be a lowercase slug of at most 40 characters.",
        };
      }
      if (seenIds.has(record.id)) {
        return {
          ok: false,
          code: "duplicate_item_id",
          message: `Tab id "${record.id}" is already used on this page.`,
        };
      }
      if (!isPageTitle(record.title)) {
        return {
          ok: false,
          code: "invalid_title",
          message: `Each tab title must be 1 to ${APP_PAGE_TITLE_MAX_CHARS} characters on one line.`,
        };
      }
      if (!isPageItemScope(record.scope)) {
        return {
          ok: false,
          code: "invalid_scope",
          message: `Each tab scope must be one of: ${PAGE_ITEM_SCOPES.join(", ")}.`,
        };
      }
      const rawWhat = record.what;
      if (!rawWhat || typeof rawWhat !== "object" || Array.isArray(rawWhat)) {
        return { ok: false, code: "invalid_item", message: 'Each tab what must have kind "arc" or "app".' };
      }
      const whatRec = rawWhat as Record<string, unknown>;
      let what: PageItemWhat;
      if (whatRec.kind === "arc") {
        if (!isArcPageId(whatRec.page)) {
          return {
            ok: false,
            code: "invalid_item",
            message: `Arc page must be one of: ${ARC_PAGE_IDS.join(", ")}.`,
          };
        }
        what = { kind: "arc", page: whatRec.page };
      } else if (whatRec.kind === "app") {
        const ref = readAppRef(whatRec.ref);
        if (!ref) {
          return {
            ok: false,
            code: "invalid_item",
            message: "App tab what.ref must name an arc or project app.",
          };
        }
        if (whatRec.view !== undefined && !isPageId(whatRec.view)) {
          return {
            ok: false,
            code: "view_not_declared",
            message: "App view must be a declared view slug.",
          };
        }
        what = whatRec.view !== undefined ? { kind: "app", ref, view: whatRec.view } : { kind: "app", ref };
        const key = appRefKey(ref);
        if (!appRefs.has(key)) {
          appRefs.set(key, ref);
        }
      } else {
        return { ok: false, code: "invalid_item", message: 'Each tab what must have kind "arc" or "app".' };
      }
      seenIds.add(record.id);
      items.push({ id: record.id, title: record.title.trim(), scope: record.scope, what });
    }

    const entries = new Map<string, AppEntry | null>();
    await Promise.all(
      [...appRefs.entries()].map(async ([key, ref]) => {
        entries.set(key, await getApp(ref, roots));
      }),
    );

    const knownTitles = new Map<string, string>();
    for (const item of items) {
      if (item.what.kind !== "app") {
        continue;
      }
      const key = appRefKey(item.what.ref);
      const entry = entries.get(key) ?? null;
      if (!entry) {
        return { ok: false, code: "not_found", message: `There is no app ${key}.` };
      }
      if (!entry.ok) {
        return { ok: false, code: "invalid_app", message: `The app does not read: ${entry.problems.join("; ")}` };
      }
      if (!entry.manifest.places.includes("page")) {
        return {
          ok: false,
          code: "place_not_listed",
          message: `This app lists only ${entry.manifest.places.join(", ")} in its manifest's places.`,
        };
      }
      knownTitles.set(key, entry.manifest.title);
      const requestedView = item.what.view;
      if (requestedView !== undefined) {
        const declared = entry.manifest.views ?? [];
        if (!declared.some((v) => v.id === requestedView)) {
          return {
            ok: false,
            code: "view_not_declared",
            message:
              declared.length > 0
                ? `App ${key} declares only views: ${declared.map((v) => v.id).join(", ")}.`
                : `App ${key} declares no views.`,
          };
        }
      }
    }

    return { ok: true, items, knownTitles };
  }

  return service;
}

/** Logs one `[apps] evt=app-page-scope-site` line per newly site-scoped item (ids and keys only, no secrets). */
function logSiteScopedItems(log: AppsLog, pageId: string, items: readonly PageItem[], who: PageSiteScopeActor): void {
  for (const item of items) {
    const app = item.what.kind === "app" ? appRefKey(item.what.ref) : `arc-page/${item.what.page}`;
    log.info({ evt: APP_PAGE_SCOPE_SITE_EVT, app, page: pageId, item: item.id, who });
  }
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
