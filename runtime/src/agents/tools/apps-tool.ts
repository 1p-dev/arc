/**
 * `apps` -- Arc apps (private-repo/1p/plans/panels/ phase 4, part 1): the agent's equivalent of the `apps.*`
 * gateway methods, through the same service (`apps/service.ts`).
 *
 * - The project is always the chat's, never an argument (the saved-recipes rule): an app ref the agent names is
 *   `arc` (Arc's own, read only) or `project` (this chat's project).
 * - `add`, `copy` and `remove` write the project's default workspace, so they need `manage` on it, as the hosting
 *   tool's `mount` does. `remove` without `confirm: true` only answers what it would remove.
 * - `place`, `unplace`, `prefer` and the page actions (`pages`, `page_create`, `page_update`, `page_delete`,
 *   `page_reset`) and rail actions (`rail`, `rail_add`, `rail_remove`, `rail_move`) touch the operator's layout, so
 *   they run only on the operator's turns and work they passed on (`inside-turn.ts`), and are refused on sandboxed and
 *   outside turns.
 * - A coding agent (the `coding` profile) may list, get, add, copy and manage sidebar pages and the app rail
 *   (`CODING_APPS_ACTIONS`), since those are layout; `remove` (deleting an app's files) and other placement/preference
 *   actions stay restricted.
 * - There is no grant or open action: an app reaches the gateway as the person who opens it, and only the operator's
 *   page opens one (`apps.session.mint`, the stated boundary of `apps/app-session-rpc.ts`).
 * - An action that throws is a fault, caught here as `rpc.ts` catches it for the gateway: its error can name host or
 *   `/proc/self/fd` paths, so the agent gets `apps_failed` with a fixed sentence and a safe code, and the apps log gets
 *   the one line.
 *
 * Linked skill: `arc-apps`.
 */

import { APPS_TOOL_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "../../apps/apps-log.js";
import { pageItemWhatEqual, readPageItemWhat } from "../../apps/pages.js";
import {
  APP_TAB_PATTERN,
  FULL_MAP_TARGETS,
  isFullMapTarget,
  setAppPanelView,
  setFullMapOpens,
  type AppPanelView,
  type FullMapOpens,
  type FullMapTarget,
} from "../../apps/panel-view.js";
import { getAppsRail, type AppsRail } from "../../apps/rail-store.js";
import {
  RAIL_ENTRY_KINDS,
  RAIL_FIXED_BOTTOM_KEYS,
  RAIL_FIXED_TOP_KEYS,
  readRailEntryId,
  readRailZone,
  type RailAddedBy,
  type RailEntryId,
  type RailOp,
} from "../../apps/rail.js";
import { getAppsService, type AppsService, type PageSiteScopeActor } from "../../apps/service.js";
import { readSidebarLayout, type SidebarLayout } from "../../apps/sidebar-layout.js";
import { APP_PLACES, type AppPage, type AppRef, type PageItem, type PageItemWhat } from "../../apps/types.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { requireWorkspaceBasePathAccess, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { resolveAgentName } from "../agent-name.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import type { AgentProfileId } from "../agent-profiles/table.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  raiseTakeOnApprovalCard,
  TAKE_ON_CARD_BUSY,
  visibleOnCard,
  type TakeOnCardDeps,
} from "./policy/take-on-card.js";
import { toolErrorResult as err, jsonToolResult as ok } from "./registry/tool-result.js";
import { AppsInput } from "./registry/tool-schemas.js";

export const APPS_TOOL_NAME = "apps";

export const APPS_TOOL_ACTIONS = [
  "list",
  "get",
  "add",
  "copy",
  "remove",
  "place",
  "unplace",
  "placements",
  "prefer",
  "pages",
  "page_create",
  "page_update",
  "page_delete",
  "page_reset",
  "rail",
  "rail_add",
  "rail_remove",
  "rail_move",
] as const;

/** What a coding agent may do with apps: write apps, arrange sidebar pages and the rail; remove stays restricted. */
export const CODING_APPS_ACTIONS: readonly string[] = [
  "list",
  "get",
  "add",
  "copy",
  "pages",
  "page_create",
  "page_update",
  "page_delete",
  "page_reset",
  "rail",
  "rail_add",
  "rail_remove",
  "rail_move",
];

export const APPS_TOOL_DESCRIPTION =
  "Arc apps: small web apps (a folder with index.html and app.json) the operator can show on sidebar Pages (alone or as a row of tabs), as a Side panel beside a chat, a Dashboard tile, or a Window on its own URL. " +
  "list and get show Arc's own apps and this project's, with why one does not read; add writes a new app into the project, copy copies one under a new name, remove deletes one (confirm: true; without it you see what would go). " +
  "pages, page_create, page_update, page_delete and page_reset read and arrange the sidebar pages and their tabs (including the built-in Dashboard page, which cannot be deleted and resets to its default tabs); place, unplace and placements manage single-app placements (page, panel, tile or window). " +
  "rail, rail_add, rail_remove and rail_move read and arrange the ribbon, the strip at the far left of Arc, in two zones: projects, pages, chats and agents. " +
  "Owner agents arrange pages, placements and the ribbon when it helps the person and say in a line what they changed (on the operator's turns and work they passed on; refused on sandboxed and outside turns). " +
  "prefer sets how an app opens in the side panel, the whole app or one of its tabs, and where the Organization pop-up's Full map opens (fullMap: panel, window or browser; for this chat with scope chat), on the operator's word and turn only. " +
  "A coding agent may list, get, add, copy and manage pages and the ribbon, not remove apps or change other placements or preferences. " +
  "Not hosting's managed apps (host_site). Load the arc-apps skill before writing an app.";

export type AppsToolContext = WorkspaceCallerContext & {
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

/** The side panel choice `prefer` asks for: the whole app, or one tab by the app's own name for it. */
function preferredView(params: Record<string, unknown>): AppPanelView | null {
  if (params.panel === "whole") {
    return { panel: "whole" };
  }
  if (params.panel === "tab" && typeof params.tab === "string" && APP_TAB_PATTERN.test(params.tab)) {
    return { panel: "tab", tab: params.tab };
  }
  return null;
}

export type AppsToolDeps = {
  /** Writes where Full map opens (`apps/panel-view.ts`); a test hands in its own. */
  setFullMapOpens?: (change: { target: FullMapTarget | null; chat?: string }) => FullMapOpens;
  /** Writes the side panel choice (`apps/panel-view.ts`); a test hands in its own. */
  setPanelView?: (ref: AppRef, view: AppPanelView) => AppPanelView;
  service?: () => AppsService;
  /** The app rail's reads and changes (`apps/rail-store.ts`); a test hands in its own. */
  rail?: () => AppsRail;
  /** The operator's sidebar layout (`apps/sidebar-layout.ts`); a test hands in its own. */
  sidebarLayout?: () => SidebarLayout;
  projectOf?: (sessionKey: string) => string;
  /** Throws unless the caller may manage the project's default workspace. */
  requireManage?: (projectId: string, ctx: AppsToolContext) => Promise<void>;
  profileOf?: (agentId: string) => AgentProfileId;
  /** The name the operator knows an agent by (`resolveAgentName`), used on site-scope approval cards. */
  agentName?: (agentId: string) => string;
  /** Approval card dependency for non-owner `scope: "site"` writes (`raiseTakeOnApprovalCard`). */
  takeOnCard?: TakeOnCardDeps;
  log?: AppsLog;
};

const PLACE_FROM_OUTSIDE = `${OUTSIDE_TURN_WHO}, so it cannot change where the operator's apps are placed. ${INSIDE_TURN_WHO}`;
const PLACE_NOT_AVAILABLE =
  "This session cannot change where the operator's apps are placed: a sandboxed session, a turn a remote peer started and a chat another instance opened leave the operator's layout alone.";

async function requireProjectManage(projectId: string, ctx: AppsToolContext): Promise<void> {
  const workspaceId = getProject(projectId)?.defaultWorkspaceId;
  if (!workspaceId) {
    throw new Error("no_project_workspace");
  }
  await requireWorkspaceBasePathAccess(workspaceId, undefined, ctx, "manage");
}

/** A ref from the tool's `source` and `name`: a project app is always this chat's project's. */
function refFrom(value: { source?: unknown; name?: unknown } | undefined, projectId: string): AppRef | null {
  if (!value || typeof value.name !== "string") {
    return null;
  }
  if (value.source === "arc") {
    return { source: "arc", name: value.name };
  }
  if (value.source === undefined || value.source === "project") {
    return { source: "project", projectId, name: value.name };
  }
  return null;
}

const NO_REF = "Name the app with name, and source: arc (Arc's own) or project (this chat's project, the default).";

/** Normalizes page items from tool input: binds any project app ref to this chat's project and defaults scope to project. */
function pageItemsFromTool(rawItems: unknown, projectId: string): unknown {
  if (!Array.isArray(rawItems)) {
    return rawItems;
  }
  return rawItems.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const record = entry as Record<string, unknown>;
    const scope = record.scope === undefined ? "project" : record.scope;
    const rawWhat = record.what;
    if (!rawWhat || typeof rawWhat !== "object" || Array.isArray(rawWhat)) {
      return { ...record, scope };
    }
    const what = rawWhat as Record<string, unknown>;
    if (what.kind === "app") {
      const rawRef =
        what.ref && typeof what.ref === "object" && !Array.isArray(what.ref)
          ? (what.ref as Record<string, unknown>)
          : undefined;
      const ref = refFrom(rawRef, projectId);
      return { ...record, scope, what: { ...what, ref } };
    }
    return { ...record, scope };
  });
}

/** Finds newly site-scoped targets in normalized tool items compared against an existing page's items. */
function pendingSiteScopeTargets(rawItems: unknown, existingItems: readonly PageItem[] = []): PageItemWhat[] {
  if (!Array.isArray(rawItems)) {
    return [];
  }
  const existingSite = existingItems.filter((item) => item.scope === "site");
  const pending: PageItemWhat[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (record.scope !== "site") {
      continue;
    }
    const what = readPageItemWhat(record.what);
    if (!what) {
      continue;
    }
    if (!existingSite.some((prev) => pageItemWhatEqual(prev.what, what))) {
      pending.push(what);
    }
  }
  return pending;
}

function siteTargetLabel(what: PageItemWhat): string {
  if (what.kind === "arc") {
    return what.page === "dashboard" ? "Dashboard" : visibleOnCard(what.page);
  }
  const name = visibleOnCard(what.ref.name);
  return what.view ? `${name} (${visibleOnCard(what.view)})` : name;
}

const RIBBON_HIDDEN_READ_NOTE =
  "The operator currently uses Compact Sidebar, so the left ribbon is hidden. Pinned projects appear in the project selector and on-menu pages appear in the sidebar menu; ribbon-only chat/agent entries and ribbon order do not show until they switch back to the ribbon.";

const RIBBON_HIDDEN_ONLY_NOTE =
  "Saved to the ribbon, which is currently hidden because the operator uses Compact Sidebar. This change will not appear on screen until they switch back to the ribbon.";

function ribbonHiddenChangeNote(op: RailOp, entry: RailEntryId): string {
  if (op === "add" && entry.kind === "project") {
    return "Saved. The project was pinned in the project selector. Its ribbon slot is saved, but the ribbon is currently hidden because the operator uses Compact Sidebar.";
  }
  if (op === "remove" && entry.kind === "project") {
    return "Saved. The project was unpinned in the project selector. Its ribbon slot is saved, but the ribbon is currently hidden because the operator uses Compact Sidebar.";
  }
  if (op === "add" && entry.kind === "page") {
    return "Saved. The page was added to the sidebar menu. Its ribbon order is saved, though the ribbon is currently hidden because the operator uses Compact Sidebar.";
  }
  if (op === "remove" && entry.kind === "page") {
    return "Saved. The page was removed from the sidebar menu. Its ribbon order is saved, though the ribbon is currently hidden because the operator uses Compact Sidebar.";
  }
  return RIBBON_HIDDEN_ONLY_NOTE;
}

export function createAppsTool(ctx: AppsToolContext, deps: AppsToolDeps = {}) {
  const service = deps.service ?? getAppsService;
  const sidebarLayout = deps.sidebarLayout ?? readSidebarLayout;
  const projectOf = deps.projectOf ?? getSessionProjectId;
  const requireManage = deps.requireManage ?? requireProjectManage;
  const profileOf = deps.profileOf ?? resolveAgentProfileId;
  const agentName = deps.agentName ?? ((id: string) => resolveAgentName({}, id));
  const log = deps.log ?? appsLog();

  const manageRefusal = async (projectId: string) => {
    try {
      await requireManage(projectId, ctx);
      return null;
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      return code === "no_project_workspace"
        ? err("no_project_workspace", "This chat's project has no default workspace to keep apps in.")
        : err("not_allowed", "Writing apps needs manage access to this project's default workspace.");
    }
  };

  const placeRefusal = () => {
    const sessionKey = ctx.sessionKey ?? "";
    if (!sessionKey) {
      return err("no_chat", "This run has no chat to change the operator's layout from.");
    }
    const refusal = readInsideTurnRefusal({ ...ctx, sessionKey });
    return refusal ? err("owner_only", refusal === "reach" ? PLACE_NOT_AVAILABLE : PLACE_FROM_OUTSIDE) : null;
  };

  /**
   * Authorizes any newly added/changed `scope: "site"` items on `page_create` / `page_update`:
   * - Owner-flagged turns (`senderIsOwner === true`, non-coding profile) write directly.
   * - Coding-profile agents and turns without `senderIsOwner` raise the operator's approval card and write only on Allow.
   */
  async function authorizeSiteScope(params: {
    targets: readonly PageItemWhat[];
    pageLabel: string;
    isCodingProfile: boolean;
  }): Promise<{ ok: true; actor: PageSiteScopeActor } | { ok: false; result: ReturnType<typeof err> }> {
    const ownerDirect = ctx.senderIsOwner === true && !params.isCodingProfile;
    if (params.targets.length === 0) {
      return { ok: true, actor: ownerDirect ? "owner-turn" : "card-allowed-agent" };
    }
    // This installation's own apps are trusted as the operator, so owner turns from them proceed without an extra card.
    if (ownerDirect) {
      return { ok: true, actor: "owner-turn" };
    }
    const sessionKey = ctx.sessionKey?.trim() ?? "";
    const agentId = (ctx.agentId ?? resolveAgentIdFromSessionKey(sessionKey))?.trim();
    const who = visibleOnCard(agentId ? agentName(agentId) : "An agent");
    const appsShown = params.targets.map(siteTargetLabel).join(", ");
    const pageShown = visibleOnCard(params.pageLabel.trim() || "new");
    const line = `Let ${who} show ${appsShown} across every project on your ${pageShown} page?`;
    const answer = await raiseTakeOnApprovalCard(
      {
        line,
        turn: ctx.operatorDeviceTurn ?? {
          sessionKey,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          ...(agentId ? { agentId } : {}),
        },
        ...(agentId ? { agentId } : {}),
        operatorOnly: true,
      },
      deps.takeOnCard,
    );
    switch (answer) {
      case "yes":
        return { ok: true, actor: "card-allowed-agent" };
      case "busy":
        return { ok: false, result: err("approval_busy", TAKE_ON_CARD_BUSY) };
      case "expired":
        return {
          ok: false,
          result: err(
            "approval_expired",
            "The operator did not answer the approval card in time, so the page was not changed.",
          ),
        };
      default:
        return {
          ok: false,
          result: err(
            "approval_denied",
            "The operator did not allow showing this app across every project, so the page was not changed.",
          ),
        };
    }
  }

  /**
   * Where the Organisation pop-up's Full map opens Live arc: for every chat (`scope: "all"`, the default) or for this
   * chat alone (`scope: "chat"`, where `fullMap: "default"` follows every chat's again). The operator's word and turn
   * only, as every layout choice here.
   */
  function preferFullMap(params: Record<string, unknown>) {
    const chat = params.scope === "chat";
    const choice = params.fullMap;
    if (!(isFullMapTarget(choice) || (chat && choice === "default"))) {
      return err(
        "invalid_view",
        `fullMap must be one of ${FULL_MAP_TARGETS.join(", ")}${chat ? ", or default to follow every chat" : ""}.`,
      );
    }
    if (chat && !ctx.sessionKey) {
      return err("no_chat", "This run has no chat to set Full map for; leave scope out to set it for every chat.");
    }
    const refused = placeRefusal();
    if (refused) {
      return refused;
    }
    const write = deps.setFullMapOpens ?? setFullMapOpens;
    const target = isFullMapTarget(choice) ? choice : null;
    return ok({ fullMapOpens: write(chat ? { target, chat: ctx.sessionKey } : { target }) });
  }

  function callerAddedBy(): RailAddedBy {
    const agentId = normalizeAgentId(ctx.agentId ?? resolveAgentIdFromSessionKey(ctx.sessionKey));
    return `agent:${agentId}`;
  }

  /** One change to the app rail, marked with the agent that made it. */
  async function changeRail(op: RailOp, params: Record<string, unknown>) {
    const refused = placeRefusal();
    if (refused) {
      return refused;
    }
    const entry = readRailEntryId(params.entry);
    const zone = params.zone !== undefined ? readRailZone(params.zone) : undefined;
    const before = params.before !== undefined ? readRailEntryId(params.before) : undefined;
    if (!entry || zone === null || before === null) {
      return err(
        "invalid_params",
        `entry, and before when given, need kind (one of ${RAIL_ENTRY_KINDS.join(", ")}) and ref, and zone when given must be top or bottom. The Dashboard is builtin dashboard, not a page.`,
      );
    }
    const rail = (deps.rail ?? getAppsRail)();
    const result = await rail.change(
      { op, entry, ...(zone ? { zone } : {}), ...(before ? { before } : {}) },
      { addedBy: callerAddedBy(), pages: service() },
    );
    if (!result.ok) {
      return err(result.code, result.message);
    }
    const hiddenNotice =
      sidebarLayout() === "compact" ? { ribbonHidden: true, note: ribbonHiddenChangeNote(op, entry) } : {};
    return ok({ ok: true, entries: rail.full(), ...hiddenNotice });
  }

  async function run(params: Record<string, unknown>) {
    const isCodingProfile = profileOf(ctx.agentId ?? resolveAgentIdFromSessionKey(ctx.sessionKey)) === "coding";
    if (typeof params.action === "string" && !CODING_APPS_ACTIONS.includes(params.action) && isCodingProfile) {
      return err(
        "coding_profile",
        `A coding agent may use ${CODING_APPS_ACTIONS.join(", ")} on apps. Removing an app and changing other placements or preferences are for the operator and their main agent.`,
      );
    }
    const projectId = projectOf(ctx.sessionKey ?? "");
    const apps = service();
    const target = refFrom(params, projectId);
    switch (params.action) {
      case "list":
        return ok({ projectId, apps: await apps.list({ projectIds: [projectId] }) });
      case "placements":
        return ok({ placements: await apps.placements() });
      case "get": {
        if (!target) {
          return err("invalid_app", NO_REF);
        }
        const app = await apps.get(target);
        return app ? ok({ app }) : err("not_found", `There is no app "${target.name}" in ${target.source}.`);
      }
      case "add": {
        const refused = await manageRefusal(projectId);
        if (refused) {
          return refused;
        }
        const result = await apps.add({ projectId, name: params.name, files: params.files });
        return result.ok ? ok({ added: result.ref }) : err(result.code, result.message);
      }
      case "copy": {
        if (!target) {
          return err("invalid_app", NO_REF);
        }
        const refused = await manageRefusal(projectId);
        if (refused) {
          return refused;
        }
        const result = await apps.copy({
          from: target,
          projectId,
          ...(params.newName !== undefined ? { name: params.newName } : {}),
        });
        return result.ok ? ok({ copied: result.ref }) : err(result.code, result.message);
      }
      case "remove": {
        if (!target) {
          return err("invalid_app", NO_REF);
        }
        const refused = await manageRefusal(projectId);
        if (refused) {
          return refused;
        }
        const result = await apps.remove({ ref: target, confirm: params.confirm === true });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "prefer": {
        if (params.fullMap !== undefined) {
          return preferFullMap(params);
        }
        if (!target) {
          return err("invalid_app", NO_REF);
        }
        const view = preferredView(params);
        if (!view) {
          return err(
            "invalid_view",
            "panel must be whole, or tab with tab set to one of the app's tabs (such as organization or decisions).",
          );
        }
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        return ok({ app: target, panelView: (deps.setPanelView ?? setAppPanelView)(target, view) });
      }
      case "place":
      case "unplace": {
        if (!target) {
          return err("invalid_app", NO_REF);
        }
        const place = params.place;
        if (place !== undefined && !(APP_PLACES as readonly unknown[]).includes(place)) {
          return err("invalid_place", `place must be one of: ${APP_PLACES.join(", ")}.`);
        }
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        if (params.action === "unplace") {
          const result = await apps.unplace({
            ref: target,
            ...(place !== undefined ? { place: place as (typeof APP_PLACES)[number] } : {}),
            ...(place === undefined || place === "page" ? { railAddedBy: callerAddedBy() } : {}),
          });
          return result.ok ? ok(result) : err(result.code, result.message);
        }
        if (place === undefined) {
          return err("invalid_place", `place is required: one of ${APP_PLACES.join(", ")}.`);
        }
        const replaces =
          params.replaces && typeof params.replaces === "object"
            ? refFrom(params.replaces as Record<string, unknown>, projectId)
            : null;
        const result = await apps.place({
          ref: target,
          place: place as (typeof APP_PLACES)[number],
          ...(typeof params.position === "number" ? { position: params.position } : {}),
          ...(replaces ? { replaces } : {}),
          ...(place === "page" ? { railAddedBy: callerAddedBy() } : {}),
        });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "pages": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        return ok({ pages: await apps.listPages() });
      }
      case "page_create": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        const items = params.items !== undefined ? pageItemsFromTool(params.items, projectId) : undefined;
        const pageLabel =
          typeof params.title === "string" && params.title.trim()
            ? params.title.trim()
            : typeof params.id === "string"
              ? params.id
              : "new";
        const auth = await authorizeSiteScope({
          targets: pendingSiteScopeTargets(items),
          pageLabel,
          isCodingProfile,
        });
        if (!auth.ok) {
          return auth.result;
        }
        const result = await apps.createPage({
          ...(params.id !== undefined ? { id: params.id } : {}),
          title: params.title,
          ...(params.icon !== undefined ? { icon: params.icon } : {}),
          ...(params.onMenu !== undefined ? { onMenu: params.onMenu } : {}),
          ...(items !== undefined ? { items } : {}),
          actor: auth.actor,
          railAddedBy: callerAddedBy(),
        });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "page_update": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        const items = params.items !== undefined ? pageItemsFromTool(params.items, projectId) : undefined;
        const ownerDirect = ctx.senderIsOwner === true && !isCodingProfile;
        let existingPage: AppPage | undefined;
        if (!ownerDirect && pendingSiteScopeTargets(items).length > 0 && typeof params.id === "string") {
          const pages = await apps.listPages();
          existingPage = pages.find((page) => page.id === params.id);
        }
        const pageLabel =
          typeof params.title === "string" && params.title.trim()
            ? params.title.trim()
            : (existingPage?.title ?? (typeof params.id === "string" ? params.id : "page"));
        const auth = await authorizeSiteScope({
          targets: pendingSiteScopeTargets(items, existingPage?.items),
          pageLabel,
          isCodingProfile,
        });
        if (!auth.ok) {
          return auth.result;
        }
        const icon = params.icon === "" ? null : params.icon;
        const result = await apps.updatePage({
          id: params.id,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(params.onMenu !== undefined ? { onMenu: params.onMenu } : {}),
          ...(items !== undefined ? { items } : {}),
          actor: auth.actor,
          ...(params.onMenu !== undefined ? { railAddedBy: callerAddedBy() } : {}),
        });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "page_delete": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        const result = await apps.deletePage({ id: params.id });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "page_reset": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        const result = await apps.resetPage(params.id !== undefined ? { id: params.id } : {});
        return result.ok ? ok(result) : err(result.code, result.message);
      }
      case "rail": {
        const refused = placeRefusal();
        if (refused) {
          return refused;
        }
        const hiddenNotice = sidebarLayout() === "compact" ? { ribbonHidden: true, note: RIBBON_HIDDEN_READ_NOTE } : {};
        return ok({
          entries: (deps.rail ?? getAppsRail)().full(),
          fixed: { top: [...RAIL_FIXED_TOP_KEYS], bottom: [...RAIL_FIXED_BOTTOM_KEYS] },
          ...hiddenNotice,
        });
      }
      case "rail_add":
        return changeRail("add", params);
      case "rail_remove":
        return changeRail("remove", params);
      case "rail_move":
        return changeRail("move", params);
      default:
        return err("invalid_action", `action must be one of: ${APPS_TOOL_ACTIONS.join(", ")}.`);
    }
  }

  return {
    name: APPS_TOOL_NAME,
    label: "Apps",
    description: APPS_TOOL_DESCRIPTION,
    parameters: AppsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        return await run(params);
      } catch (error) {
        const action = (APPS_TOOL_ACTIONS as readonly unknown[]).includes(params.action)
          ? String(params.action)
          : "the call";
        const cause = safeErrorCode(error);
        log.error({ evt: APPS_TOOL_FAILED_EVT, action, cause, ...(ctx.sessionKey ? { session: ctx.sessionKey } : {}) });
        return err("apps_failed", `The apps tool could not finish ${action} (${cause}). The runtime log has the line.`);
      }
    },
  };
}
