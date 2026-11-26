/**
 * `apps` -- Arc apps (private-repo/1p/plans/panels/ phase 4, part 1): the agent's equivalent of the `apps.*`
 * gateway methods, through the same service (`apps/service.ts`).
 *
 * - The project is always the chat's, never an argument (the saved-recipes rule): an app ref the agent names is
 *   `arc` (Arc's own, read only) or `project` (this chat's project).
 * - `add`, `copy` and `remove` write the project's default workspace, so they need `manage` on it, as the hosting
 *   tool's `mount` does. `remove` without `confirm: true` only answers what it would remove.
 * - `place` and `unplace` change the operator's own layout, so they run only on the operator's turns
 *   (`inside-turn.ts`), exactly as the panels tool's `side` does. So does `prefer`, the person's choice of how an app
 *   opens in the side panel (the whole app, or one of its tabs: `apps/panel-view.ts`).
 * - A coding agent (the `coding` profile) may only list, get, add and copy (the rule set for part 1, recorded in
 *   engram/inbox/2026-11-20-apps-registry.md): it writes apps and carries nothing of the web interface, so removing
 *   an app and the operator's placements are not its to touch. Without this, a coding worker the operator's turn
 *   passed work to would pass the turn check above, and remove needs only the same `manage` as add.
 * - There is no grant or open action: an app reaches the gateway as the person who opens it, and only the operator's
 *   page opens one (`apps.session.mint`, the stated boundary of `apps/app-session-rpc.ts`).
 * - An action that throws is a fault, caught here as `rpc.ts` catches it for the gateway: its error can name host or
 *   `/proc/self/fd` paths, so the agent gets `apps_failed` with a fixed sentence and a safe code, and the apps log gets
 *   the one line.
 *
 * Linked skill: `arc-apps`.
 */

import { APPS_TOOL_FAILED_EVT, appsLog, safeErrorCode, type AppsLog } from "../../apps/apps-log.js";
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
import { getAppsService, type AppsService } from "../../apps/service.js";
import { APP_PLACES, type AppRef } from "../../apps/types.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { requireWorkspaceBasePathAccess, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import type { AgentProfileId } from "../agent-profiles/table.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";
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
] as const;

/** What a coding agent may do with apps. */
export const CODING_APPS_ACTIONS: readonly string[] = ["list", "get", "add", "copy"];

export const APPS_TOOL_DESCRIPTION =
  "Arc apps: small web apps (a folder with index.html and app.json) the operator can place as a Page on the menu, a Side panel beside a chat, a Dashboard tile, or a Window on its own URL. " +
  "list and get show Arc's own apps and this project's, with why one does not read; add writes a new app into the project, copy copies one under a new name, remove deletes one (confirm: true; without it you see what would go). " +
  "place and unplace put an app where the operator asked (page, panel, tile or window), on their own turns only; placements shows where apps are. prefer sets how an app opens in the side panel, the whole app or one of its tabs, and where the Organisation pop-up's Full map opens (fullMap: panel, window or browser; for this chat with scope chat), on the operator's word and turn only. A coding agent may only list, get, add and copy. " +
  "Not hosting's managed apps (host_site). Load the arc-apps skill before writing an app.";

export type AppsToolContext = WorkspaceCallerContext & {
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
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
  projectOf?: (sessionKey: string) => string;
  /** Throws unless the caller may manage the project's default workspace. */
  requireManage?: (projectId: string, ctx: AppsToolContext) => Promise<void>;
  profileOf?: (agentId: string) => AgentProfileId;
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

export function createAppsTool(ctx: AppsToolContext, deps: AppsToolDeps = {}) {
  const service = deps.service ?? getAppsService;
  const projectOf = deps.projectOf ?? getSessionProjectId;
  const requireManage = deps.requireManage ?? requireProjectManage;
  const profileOf = deps.profileOf ?? resolveAgentProfileId;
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

  async function run(params: Record<string, unknown>) {
    if (
      typeof params.action === "string" &&
      !CODING_APPS_ACTIONS.includes(params.action) &&
      profileOf(ctx.agentId ?? resolveAgentIdFromSessionKey(ctx.sessionKey)) === "coding"
    ) {
      return err(
        "coding_profile",
        `A coding agent may ${CODING_APPS_ACTIONS.join(", ")} apps. Removing an app and where apps are placed are for the operator and their main agent.`,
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
            "panel must be whole, or tab with tab set to one of the app's tabs (such as now or decisions).",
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
          });
          return ok(result);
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
        });
        return result.ok ? ok(result) : err(result.code, result.message);
      }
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
