/**
 * `panels` -- the tabs beside the chat (private-repo/1p/plans/panels/).
 *
 * The agent opens, lists, focuses, updates and closes the tabs the person sees
 * beside the chat. The tabs are runtime state on the chat's own row, so they
 * survive a reload and reach every device with the chat open; the person's own
 * changes come back to the agent as silent `panel-event` entries and as the
 * `[Open tabs]` trailing context.
 *
 * Replaces `workspace_preview`, `preview_url`, `workspace_show` and
 * `panel_command`'s `panel.open` / `panel.close` / `flowdown.open` /
 * `provider.approval`, which opened a single browser-side pane from a live
 * tool event the page might miss. Every result carries the full tab list.
 */

import { getPanelsService, type PanelsService } from "../../panels/service.js";
import { DEFAULT_PANELS_SIDE, PANELS_SIDES, readPanelsSide, setPanelsSide } from "../../panels/side.js";
import { panelTabsForAgent, type PanelRefusal } from "../../panels/state.js";
import type { PanelsState } from "../../panels/types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";
import { jsonToolResult as ok, toolErrorResult as err } from "./registry/tool-result.js";
import { PanelsInput } from "./registry/tool-schemas.js";

export const PANELS_TOOL_NAME = "panels";

export const PANELS_TOOL_DESCRIPTION =
  "Show things to the person in tabs beside the chat, and manage those tabs. " +
  "A tab can show a workspace file (documents, Markdown, PDF, Word, Excel, images, audio, video, code; a text file can open at highlighted lines), a workspace folder, a hosted site or any web page (a YouTube or Vimeo link plays in its player), the managed browser's live view, a flow, the agent templates, a provider approval, or a card you showed with ui_show. " +
  "The person sees one tab at a time under a strip of tab names; while any tab is open the sidebar hides and the chat narrows beside it. " +
  "Every tab needs a short title (at most 24 characters) naming the thing shown. Opening something already open focuses its tab instead of adding another. " +
  "Each result lists every open tab with its id; the person can switch and close tabs too, and you are told what they did. " +
  "The person also chooses which side of the chat the tabs open on, left or right, for every chat: the side action reads or sets it. " +
  "Load the panels skill for when to use which kind.";

/** The run's own facts, which decide whether a turn may change the person's layout setting (`inside-turn.ts`). */
export type PanelsToolContext = WorkspaceCallerContext & {
  messageChannel?: string;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

const SIDE_NOTE =
  "The side applies on a desktop or a wide window. A phone shows the tabs as a tab of its own beside Chat, so it has no side.";
const SIDE_FROM_OUTSIDE = `${OUTSIDE_TURN_WHO}, so it cannot change where the person's tabs open. ${INSIDE_TURN_WHO}`;
const SIDE_NOT_AVAILABLE =
  "This session cannot change where the person's tabs open: a sandboxed session, a turn a remote peer started and a chat another instance opened leave the person's layout alone.";

/** `side`: read the person's tab side, or set it. It is the person's setting, not a tab, so it needs no chat's tabs. */
function sideAction(ctx: PanelsToolContext, params: Record<string, unknown>) {
  const requested = params.side;
  if (requested === undefined || requested === null || requested === "") {
    return ok({ side: readPanelsSide(), default: DEFAULT_PANELS_SIDE, note: SIDE_NOTE });
  }
  if (typeof requested !== "string" || !(PANELS_SIDES as readonly string[]).includes(requested)) {
    return err("invalid_side", `side must be one of: ${PANELS_SIDES.join(", ")}.`);
  }
  const sessionKey = ctx.sessionKey ?? "";
  if (!sessionKey) {
    return err("no_chat", "This run has no chat to change the person's layout from.");
  }
  const refusal = readInsideTurnRefusal({ ...ctx, sessionKey });
  if (refusal) {
    return err("owner_only", refusal === "reach" ? SIDE_NOT_AVAILABLE : SIDE_FROM_OUTSIDE);
  }
  const changed = setPanelsSide(requested as (typeof PANELS_SIDES)[number]);
  return ok({ side: changed.side, previous: changed.previous, note: SIDE_NOTE });
}

function sourceFrom(params: Record<string, unknown>): Record<string, unknown> {
  const source: Record<string, unknown> = {};
  for (const key of ["workspaceId", "path", "url", "templateId", "providerId", "line", "lineEnd", "uiId", "appName"]) {
    if (params[key] !== undefined) {
      source[key] = params[key];
    }
  }
  return source;
}

function refused(result: PanelRefusal) {
  return err(result.code, result.message);
}

function withTabs(state: PanelsState, extra: Record<string, unknown>) {
  return ok({ ...extra, tabs: panelTabsForAgent(state) });
}

export function createPanelsTool(ctx: PanelsToolContext, service: () => PanelsService = getPanelsService) {
  return {
    name: PANELS_TOOL_NAME,
    label: "Panels",
    description: PANELS_TOOL_DESCRIPTION,
    parameters: PanelsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      // The person's layout setting, not this chat's tabs: it works from any channel they ask on.
      if (params.action === "side") {
        return sideAction(ctx, params);
      }
      if (ctx.messageChannel && ctx.messageChannel !== INTERNAL_MESSAGE_CHANNEL) {
        return err(
          "panels_unsupported_channel",
          "Tabs show only in the web chat. On this channel, send the file or link in your reply instead.",
        );
      }
      const sessionKey = ctx.sessionKey ?? "";
      if (!sessionKey) {
        return err("no_chat", "This run has no chat to show tabs in.");
      }
      const opener = { actor: "agent" as const, workspace: ctx };
      const panels = service();
      switch (params.action) {
        case "list":
          return withTabs(panels.get(sessionKey).state, {});
        case "open": {
          const result = await panels.open({
            sessionKey,
            kind: params.kind,
            title: params.title,
            source: sourceFrom(params),
            opener,
            ...(params.focus === false ? { focus: false } : {}),
          });
          if (!result.ok) {
            return refused(result);
          }
          const tab = result.change.tab;
          const blocked = tab.kind === "url" && tab.source.blocked;
          return withTabs(result.state, {
            opened: tab.id,
            ...(result.change.type === "opened" && result.change.existed ? { alreadyOpen: true } : {}),
            ...(blocked
              ? {
                  note: `The site refuses to be shown inside a tab (${tab.source.blocked?.header ?? tab.source.blocked?.reason}). The tab shows the person an "Open in a new tab" button instead; tell them plainly.`,
                }
              : {}),
          });
        }
        case "focus": {
          const result = panels.focus({ sessionKey, tabId: params.tabId, opener });
          return result.ok ? withTabs(result.state, { visible: result.change.tab.id }) : refused(result);
        }
        case "update": {
          const result = await panels.update({
            sessionKey,
            tabId: params.tabId,
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(Object.keys(sourceFrom(params)).length > 0 ? { source: sourceFrom(params) } : {}),
            ...(params.reload === true ? { reload: true } : {}),
            opener,
          });
          return result.ok ? withTabs(result.state, { updated: result.change.tab.id }) : refused(result);
        }
        case "close": {
          const result = panels.close({ sessionKey, tabId: params.tabId, opener });
          return result.ok ? withTabs(result.state, { closed: result.change.tab.id }) : refused(result);
        }
        default:
          return err("invalid_action", "action must be one of: open, list, focus, update, close, side.");
      }
    },
  };
}
