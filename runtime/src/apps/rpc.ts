import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller, isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { APPS_METHOD_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "./apps-log.js";
import { defaultDashboardPage } from "./pages.js";
import { appConnectionOf } from "./permissions/index.js";
import { isAppPlace, readAppRef, readProjectId } from "./placements.js";
import { getAppsRail, type AppsRail, type RailChangeResult } from "./rail-store.js";
import {
  RAIL_ENTRY_KINDS,
  RAIL_OPS,
  RAIL_ZONES,
  readRailEntryId,
  readRailZone,
  type RailEntry,
  type RailEntryId,
  type RailOp,
  type RailZone,
} from "./rail.js";
import type { AppsRefusal, AppsService } from "./service.js";
import { APP_PLACES, type AppPage, type AppRef, type ArcPageId, type PageItem } from "./types.js";

/**
 * The operator's pages' half of Arc apps (private-repo/1p/plans/panels/ phase 4, part 1):
 *
 * - Every method is WRITE. `apps.list { projectIds? }`, `apps.get { ref }` and `apps.placements` read every
 *   project's workspace (a placement answers its app's title and problems from `app.json`), and a READ-only key must
 *   not read apps from a workspace (operator ruling, 20 Nov 2026), as `workspace.files.list` is WRITE.
 * - `apps.add { projectId, name, files }`, `apps.copy { from, projectId, name? }`, `apps.remove { ref, confirm? }`,
 *   `apps.place { ref, place, position?, replaces? }` and `apps.unplace { ref, place? }` change things.
 *
 * A refusal is an answer, `{ ok: false, code, message }`, so the page can say what went wrong; only malformed
 * parameters are a request error. Every write that changes something emits `apps.changed`.
 *
 * A method that throws is a fault. Its error can name host paths (an `EACCES` on a workspace file), so the caller
 * gets a fixed sentence and the code, and the log gets the one line, here where it is handled.
 */

export const APPS_LIST_METHOD = "apps.list";
export const APPS_GET_METHOD = "apps.get";
export const APPS_PLACEMENTS_METHOD = "apps.placements";
export const APPS_ADD_METHOD = "apps.add";
export const APPS_COPY_METHOD = "apps.copy";
export const APPS_REMOVE_METHOD = "apps.remove";
export const APPS_PLACE_METHOD = "apps.place";
export const APPS_UNPLACE_METHOD = "apps.unplace";

export const APPS_PAGES_LIST_METHOD = "apps.pages.list";
export const APPS_PAGES_CREATE_METHOD = "apps.pages.create";
export const APPS_PAGES_UPDATE_METHOD = "apps.pages.update";
export const APPS_PAGES_DELETE_METHOD = "apps.pages.delete";
export const APPS_PAGES_RESET_METHOD = "apps.pages.reset";

/** Configurable sidebar pages RPC methods (WRITE-scoped like `apps.placements`). */
export const APPS_PAGES_METHODS = [
  APPS_PAGES_LIST_METHOD,
  APPS_PAGES_CREATE_METHOD,
  APPS_PAGES_UPDATE_METHOD,
  APPS_PAGES_DELETE_METHOD,
  APPS_PAGES_RESET_METHOD,
] as const;

export const APPS_RAIL_GET_METHOD = "apps.rail.get";
export const APPS_RAIL_UPDATE_METHOD = "apps.rail.update";

/** The app rail's saved order (`rail.ts`), WRITE-scoped like the pages. No app's connection calls either. */
export const APPS_RAIL_METHODS = [APPS_RAIL_GET_METHOD, APPS_RAIL_UPDATE_METHOD] as const;

/** Every apps method. Listing, reading, placements and pages (titles are workspace content) read every project's
 *  workspace, so they are WRITE, as `workspace.files.list` is (operator ruling, 20 Nov 2026); adding, copying,
 *  removing, placing and editing pages are WRITE as changes. */
export const APPS_WRITE_SCOPE_METHODS = [
  APPS_LIST_METHOD,
  APPS_GET_METHOD,
  APPS_PLACEMENTS_METHOD,
  APPS_ADD_METHOD,
  APPS_COPY_METHOD,
  APPS_REMOVE_METHOD,
  APPS_PLACE_METHOD,
  APPS_UNPLACE_METHOD,
  ...APPS_PAGES_METHODS,
  ...APPS_RAIL_METHODS,
] as const;

export type AppsPagesMethod = (typeof APPS_PAGES_METHODS)[number];

export type AppsPagesListParams = Record<string, never>;
export type AppsPagesListResult = { pages: AppPage[] };

export type AppsPagesCreateParams = {
  id?: string;
  title: string;
  icon?: string;
  onMenu?: boolean;
  items?: PageItem[];
};

export type AppsPagesUpdateParams = {
  id: string;
  title?: string;
  icon?: string | null;
  onMenu?: boolean;
  items?: PageItem[];
};

export type AppsPagesDeleteParams = {
  id: string;
};

export type AppsPagesResetParams = {
  id?: ArcPageId;
};

export type AppsPagesMutationResult = { ok: true; pages: AppPage[] } | AppsRefusal;
export type AppsPagesCreateResult = AppsPagesMutationResult;
export type AppsPagesUpdateResult = AppsPagesMutationResult;
export type AppsPagesDeleteResult = AppsPagesMutationResult;
export type AppsPagesResetResult = AppsPagesMutationResult;

export type AppsPagesMethodShapes = {
  [APPS_PAGES_LIST_METHOD]: { params: AppsPagesListParams; result: AppsPagesListResult };
  [APPS_PAGES_CREATE_METHOD]: { params: AppsPagesCreateParams; result: AppsPagesCreateResult };
  [APPS_PAGES_UPDATE_METHOD]: { params: AppsPagesUpdateParams; result: AppsPagesUpdateResult };
  [APPS_PAGES_DELETE_METHOD]: { params: AppsPagesDeleteParams; result: AppsPagesDeleteResult };
  [APPS_PAGES_RESET_METHOD]: { params: AppsPagesResetParams; result: AppsPagesResetResult };
};

/** Empty when nothing is stored: the page draws the built-in order. */
export type AppsRailGetResult = { entries: RailEntry[] };
export type AppsRailUpdateParams = RailEntryId & { op: RailOp; zone?: RailZone; before?: RailEntryId };
export type AppsRailUpdateResult = RailChangeResult;

export const SITE_SCOPE_NEEDS_OPERATOR_CODE = "site_scope_needs_operator";

const SITE_SCOPE_NEEDS_OPERATOR: AppsRefusal = {
  ok: false,
  code: SITE_SCOPE_NEEDS_OPERATOR_CODE,
  message: "Only the operator's own connection can set or keep a page tab at whole-site scope.",
};

const OWNER_ONLY_APP_MUTATION: AppsRefusal = {
  ok: false,
  code: "owner_only",
  message: "Only an owner connection may modify apps or sidebar pages.",
};

function canWriteSiteScope(client: GatewayClient | null | undefined): boolean {
  return isOwnerOperatorCaller(client) && !appConnectionOf(client);
}

function hasSiteScopeItem(items: unknown): boolean {
  if (!Array.isArray(items)) {
    return false;
  }
  return items.some(
    (entry) =>
      Boolean(entry) &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).scope === "site",
  );
}

/** Whether this stored page has a whole-site tab, which only the owner operator's own connection may keep in a write. */
async function pageHasSiteScope(service: AppsService, id: string): Promise<boolean> {
  const page = (await service.listPages()).find((entry) => entry.id === id);
  return page !== undefined && hasSiteScopeItem(page.items);
}

class BadParams extends Error {}

function railEntry(value: unknown, field: string): RailEntryId {
  const parsed = readRailEntryId(value);
  if (!parsed) {
    throw new BadParams(`${field} must be a kind (${RAIL_ENTRY_KINDS.join(", ")}) and the ref of one`);
  }
  return parsed;
}

function ref(value: unknown, field = "ref"): AppRef {
  const parsed = readAppRef(value);
  if (!parsed) {
    throw new BadParams(`${field} must be { source: "arc", name } or { source: "project", projectId, name }`);
  }
  return parsed;
}

function projectId(value: unknown): string {
  const parsed = readProjectId(value);
  if (!parsed) {
    throw new BadParams("projectId must be a project id");
  }
  return parsed;
}

function projectIds(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 50) {
    throw new BadParams("projectIds must be a list of at most 50 project ids");
  }
  return value.map(projectId);
}

export function createAppsHandlers(params: {
  service: () => AppsService;
  rail?: () => AppsRail;
  log?: AppsLog;
}): GatewayRequestHandlers {
  const log = params.log ?? appsLog();
  const rail = params.rail ?? getAppsRail;
  const handle =
    (
      method: string,
      run: (
        p: Record<string, unknown>,
        service: AppsService,
        client: GatewayClient | null | undefined,
      ) => Promise<unknown>,
    ): GatewayRequestHandlers[string] =>
    async ({ params: raw, respond, client }) => {
      const p = raw && typeof raw === "object" ? raw : {};
      try {
        respond(true, await run(p, params.service(), client));
      } catch (error) {
        if (error instanceof BadParams) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, error.message));
          return;
        }
        const cause = safeErrorCode(error);
        log.error({ evt: APPS_METHOD_FAILED_EVT, method, cause });
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `The apps service could not finish ${method} (${cause}). The runtime log has the line.`,
          ),
        );
      }
    };

  return {
    [APPS_LIST_METHOD]: handle(APPS_LIST_METHOD, async (p, service) => ({
      apps: await service.list({ projectIds: projectIds(p.projectIds) }),
    })),
    [APPS_GET_METHOD]: handle(APPS_GET_METHOD, async (p, service) => {
      const app = await service.get(ref(p.ref), { revision: true });
      return app ? { ok: true, app } : { ok: false, code: "not_found", message: "There is no such app." };
    }),
    [APPS_PLACEMENTS_METHOD]: handle(APPS_PLACEMENTS_METHOD, async (_p, service) => ({
      placements: await service.placements(),
    })),
    [APPS_ADD_METHOD]: handle(APPS_ADD_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.add({ projectId: projectId(p.projectId), name: p.name, files: p.files });
    }),
    [APPS_COPY_METHOD]: handle(APPS_COPY_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.copy({
        from: ref(p.from, "from"),
        projectId: projectId(p.projectId),
        ...(p.name !== undefined ? { name: p.name } : {}),
      });
    }),
    [APPS_REMOVE_METHOD]: handle(APPS_REMOVE_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.remove({ ref: ref(p.ref), confirm: p.confirm === true });
    }),
    [APPS_PLACE_METHOD]: handle(APPS_PLACE_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      const place = p.place;
      if (!isAppPlace(place)) {
        throw new BadParams(`place must be one of ${APP_PLACES.join(", ")}`);
      }
      const position = p.position;
      if (position !== undefined && !(typeof position === "number" && Number.isInteger(position) && position >= 0)) {
        throw new BadParams("position must be a whole number from 0");
      }
      return service.place({
        ref: ref(p.ref),
        place,
        ...(typeof position === "number" ? { position } : {}),
        ...(p.replaces !== undefined ? { replaces: ref(p.replaces, "replaces") } : {}),
      });
    }),
    [APPS_UNPLACE_METHOD]: handle(APPS_UNPLACE_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      const place = p.place;
      if (place !== undefined && !isAppPlace(place)) {
        throw new BadParams(`place must be one of ${APP_PLACES.join(", ")}`);
      }
      return service.unplace({ ref: ref(p.ref), ...(isAppPlace(place) ? { place } : {}) });
    }),
    [APPS_PAGES_LIST_METHOD]: handle(APPS_PAGES_LIST_METHOD, async (_p, service) => ({
      pages: await service.listPages(),
    })),
    [APPS_PAGES_CREATE_METHOD]: handle(APPS_PAGES_CREATE_METHOD, async (p, service, client) => {
      if (typeof p.title !== "string") {
        throw new BadParams("title must be a string");
      }
      if (p.id !== undefined && typeof p.id !== "string") {
        throw new BadParams("id must be a string");
      }
      if (p.icon !== undefined && typeof p.icon !== "string") {
        throw new BadParams("icon must be a string");
      }
      if (p.onMenu !== undefined && typeof p.onMenu !== "boolean") {
        throw new BadParams("onMenu must be a boolean");
      }
      if (p.items !== undefined && !Array.isArray(p.items)) {
        throw new BadParams("items must be an array");
      }
      if (hasSiteScopeItem(p.items) && !canWriteSiteScope(client)) {
        return SITE_SCOPE_NEEDS_OPERATOR;
      }
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.createPage({
        ...(p.id !== undefined ? { id: p.id } : {}),
        title: p.title,
        ...(p.icon !== undefined ? { icon: p.icon } : {}),
        ...(p.onMenu !== undefined ? { onMenu: p.onMenu } : {}),
        ...(p.items !== undefined ? { items: p.items } : {}),
      });
    }),
    [APPS_PAGES_UPDATE_METHOD]: handle(APPS_PAGES_UPDATE_METHOD, async (p, service, client) => {
      if (typeof p.id !== "string") {
        throw new BadParams("id must be a string");
      }
      if (p.title !== undefined && typeof p.title !== "string") {
        throw new BadParams("title must be a string");
      }
      if (p.icon !== undefined && p.icon !== null && typeof p.icon !== "string") {
        throw new BadParams("icon must be a string or null");
      }
      if (p.onMenu !== undefined && typeof p.onMenu !== "boolean") {
        throw new BadParams("onMenu must be a boolean");
      }
      if (p.items !== undefined && !Array.isArray(p.items)) {
        throw new BadParams("items must be an array");
      }
      if (!canWriteSiteScope(client)) {
        if (p.items !== undefined) {
          if (hasSiteScopeItem(p.items)) {
            return SITE_SCOPE_NEEDS_OPERATOR;
          }
        } else if (await pageHasSiteScope(service, p.id)) {
          return SITE_SCOPE_NEEDS_OPERATOR;
        }
      }
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.updatePage({
        id: p.id,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.icon !== undefined ? { icon: p.icon } : {}),
        ...(p.onMenu !== undefined ? { onMenu: p.onMenu } : {}),
        ...(p.items !== undefined ? { items: p.items } : {}),
      });
    }),
    [APPS_PAGES_DELETE_METHOD]: handle(APPS_PAGES_DELETE_METHOD, async (p, service, client) => {
      if (typeof p.id !== "string") {
        throw new BadParams("id must be a string");
      }
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.deletePage({ id: p.id });
    }),
    [APPS_PAGES_RESET_METHOD]: handle(APPS_PAGES_RESET_METHOD, async (p, service, client) => {
      if (p.id !== undefined && typeof p.id !== "string") {
        throw new BadParams("id must be a string");
      }
      if (hasSiteScopeItem(defaultDashboardPage().items) && !canWriteSiteScope(client)) {
        return SITE_SCOPE_NEEDS_OPERATOR;
      }
      if (client && !isOwnerOperatorCaller(client)) {
        return OWNER_ONLY_APP_MUTATION;
      }
      return service.resetPage(p.id !== undefined ? { id: p.id } : {});
    }),
    [APPS_RAIL_GET_METHOD]: handle(APPS_RAIL_GET_METHOD, async () => ({ entries: rail().read() })),
    [APPS_RAIL_UPDATE_METHOD]: handle(APPS_RAIL_UPDATE_METHOD, async (p, service, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        return {
          ok: false,
          code: "owner_only",
          message: "Only an owner connection may change the bar of icons on the left.",
        } satisfies AppsRefusal;
      }
      const op = RAIL_OPS.find((known) => known === p.op);
      if (!op) {
        throw new BadParams(`op must be one of ${RAIL_OPS.join(", ")}`);
      }
      const entry = railEntry(p, "the entry");
      const zone = p.zone !== undefined ? readRailZone(p.zone) : undefined;
      if (zone === null) {
        throw new BadParams(`zone must be one of ${RAIL_ZONES.join(", ")}`);
      }
      const before = p.before !== undefined ? railEntry(p.before, "before") : undefined;
      // Adding or removing a page writes it (`onMenu`), so the rule of `apps.pages.update` holds here as well.
      const writesPage = entry.kind === "page" && op !== "move";
      if (writesPage && !canWriteSiteScope(client) && (await pageHasSiteScope(service, entry.ref))) {
        return SITE_SCOPE_NEEDS_OPERATOR;
      }
      return rail().change(
        { op, entry, ...(zone ? { zone } : {}), ...(before ? { before } : {}) },
        { addedBy: isOperatorCaller(client) ? "person" : "system", pages: service },
      );
    }),
  };
}
