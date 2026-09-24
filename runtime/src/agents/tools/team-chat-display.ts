/**
 * `team_chat_display`: read or set how messages between agents show in the
 * operator's chats (`infra/team-chat-display.ts`: show, compact or hide).
 *
 * WHY A TOOL OF ITS OWN, and not an action on `teammate`. The operator can ask
 * any agent on the instance, so every agent needs it, and `teammate` is not on
 * every agent: a sandboxed agent has none (it is not on the jail floor, and
 * putting it there would hand a jailed agent a route to message local agents),
 * and an agent with an exclusive `tools.allow` keeps it only when the operator
 * listed it. `operator_notify`, the one tool every agent does have, is a
 * one-way alert with a required message. So this is a one-field tool beside
 * it: in every ordinary agent's allowlist (`TOOLS_ANY_ACTIVE`, loaded on
 * demand), the support group, and the jail floor (`SANDBOX_BUILTINS`), where
 * it is safe because all it can do is write one of three words to the
 * operator's card.
 *
 * ONLY THE OPERATOR'S OWN TURNS. The tool is owner-only (`ownerOnly: true`),
 * so a turn whose sender is not the operator never sees it and cannot call it:
 * a stranger on a sandboxed agent's public channel, a peer on another
 * instance (never the owner, `agents/session-owner-authority.ts`), a visitor on
 * a public link (also left off that turn's allow-list,
 * `OPERATOR_ONLY_FLOOR_TOOLS`). The operator's own chat with any agent,
 * sandboxed ones included, is an owner turn.
 *
 * LIVE AND DURABLE. The value is on the operator's card, so it survives a
 * restart and is the same in every project; the write goes through
 * `updateContact`, whose `contacts.changed` event makes an open chat re-read
 * the card and redraw at once. No config write, so no gateway reload.
 */

import { OperatorCardFieldRefusal } from "../../flowdown/runtime/contacts.js";
import { readOperatorTeamChatDisplay, setOperatorTeamChatDisplay } from "../../flowdown/runtime/operator-card.js";
import {
  checkTeamChatDisplayMode,
  DEFAULT_TEAM_CHAT_DISPLAY,
  TEAM_CHAT_DISPLAY_MODES,
} from "../../infra/team-chat-display.js";
import { jsonResult } from "./common.js";
import { toolRefusalResult } from "./registry/tool-result.js";

export const TEAM_CHAT_DISPLAY_TOOL_NAME = "team_chat_display";

export const TEAM_CHAT_DISPLAY_TOOL_DESCRIPTION =
  "Read or set how messages between agents show in the operator's chats, for the whole instance: show (every card), compact (each run folds into one line) or hide (a small marker). Omit mode to read it. It is the operator's display setting, not how you work: keep answering teammates with teammate send in every mode. Set it when the operator asks to see less or more of the agents' messages.";

export function createTeamChatDisplayTool() {
  return {
    name: TEAM_CHAT_DISPLAY_TOOL_NAME,
    label: "Team message display",
    ownerOnly: true,
    description: TEAM_CHAT_DISPLAY_TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: [...TEAM_CHAT_DISPLAY_MODES],
          description: "The mode to set. Omit it to read the current one.",
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>) {
      const requested = params?.mode;
      if (requested === undefined || requested === null || requested === "") {
        return jsonResult({ status: "ok", mode: readOperatorTeamChatDisplay(), default: DEFAULT_TEAM_CHAT_DISPLAY });
      }
      const modeCheck = checkTeamChatDisplayMode(requested);
      if (!modeCheck.ok) {
        return toolRefusalResult(modeCheck.code, modeCheck.message);
      }
      const previous = readOperatorTeamChatDisplay();
      try {
        const mode = setOperatorTeamChatDisplay(modeCheck.mode);
        return jsonResult({ status: "ok", mode, previous });
      } catch (error) {
        if (error instanceof OperatorCardFieldRefusal) {
          const fieldRefusal = error;
          return toolRefusalResult(fieldRefusal.code, fieldRefusal.message);
        }
        throw error;
      }
    },
  };
}
