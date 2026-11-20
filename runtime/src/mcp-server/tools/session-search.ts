import { z } from "zod";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import { createContextSearchTool } from "../../search/context-search.js";
import { PUBLIC_CHATS_PARAM } from "../../sessions/public-chat-param.js";
import { type McpSessionToolDefinition, McpToolError } from "../tool-definition.js";
import { zodShapeOf } from "./session-arc.js";

/**
 * `context_search` for a coding harness: the agent tool itself, run as the
 * starter's agent (`actor.agentId`) in the starter's session, so its project
 * scope is the starter's (Frank, D-4c33c7141a18: the harness "can search what
 * its agent can search"; the key is general, with no list of sources drawn up
 * per start).
 *
 * WHAT IT REACHES. What the starter's agent can search, and no further: its
 * own memory space, the project's connected sources and code indexes such as
 * `fold:1p`, under the agent source policy the agent tool applies
 * (`callerPolicy { kind: "agent" }`); `sources` narrows within that and never
 * widens it. It never uses the operator key's `memory_search`/`memory_read`,
 * which search every space on the instance. No Fold token reaches the harness.
 *
 * WHAT IT LEAVES OUT. Only searching and `action: "read"`, which opens a
 * via-read row's file through the agent tool's own `handleFoldRead` and its
 * containment. The management actions change the project's search defaults
 * and are refused, as is `publicChats`. Results are pointers only
 * (`attach: []`, forced): a harness cannot take Arc's skills or tools, and
 * hydration attaches tools to an agent turn. `raw: true` stays.
 */

const STANDING_REFUSAL =
  "This session no longer stands as Player One started it: the session has ended, its starter changed, or its harness was switched off. Nothing was searched.";

/** The agent tool's arguments a harness may not send: the defaults actions' ids, public chats, and what to attach. */
const FIELDS_LEFT_OUT: ReadonlySet<string> = new Set(["sourceIds", PUBLIC_CHATS_PARAM, "attach"]);

/** The one `action` a harness may send: anything else changes the project's search defaults. */
const READ_ACTION = "read";

const DESCRIPTION =
  "Finds what Arc knows about the work in front of you: memory, past chats and jobs, files, and the code indexes this agent can search. Call it before each new step or file, and again when the task changes. " +
  "Write the brief as you would ask a colleague: what you are doing, what you need, exact names or error text; `query` and `keywords` decide what can be found. " +
  '`sources` narrows to a code index such as ["fold:1p"]. Results are pointers; `action: "read"` with `source`, `path` and `lines` opens a hit. `raw: true` is for an exact lookup.';

/** The agent tool's own parameters, the same for every agent: the schema this one is cut from. */
const AGENT_PARAMETERS = createContextSearchTool(DEFAULT_AGENT_ID).parameters;

function inputShape(): z.ZodRawShape {
  const shape = zodShapeOf(AGENT_PARAMETERS);
  return {
    ...Object.fromEntries(Object.entries(shape).filter(([name]) => !FIELDS_LEFT_OUT.has(name))),
    action: z.enum([READ_ACTION]).optional().describe("read opens a via read row's file instead of searching."),
  };
}

/** The agent tool's answer as text: a string on every pointer-only path, and its text part otherwise. */
function textOf(answer: unknown): string {
  if (typeof answer === "string") {
    return answer;
  }
  const content = (answer as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
  return content?.find((part) => part.type === "text")?.text ?? "";
}

export const SESSION_CONTEXT_SEARCH_TOOL: McpSessionToolDefinition = {
  name: "context_search",
  description: DESCRIPTION,
  inputSchema: inputShape(),
  async run(ctx, args) {
    const { actor } = ctx;
    actor.requireStanding(STANDING_REFUSAL);
    // The schema already holds these out; refused here too, so no path past it reaches the agent tool.
    if (args.action !== undefined && args.action !== READ_ACTION) {
      throw new McpToolError(
        "invalid_argument",
        'Only action "read" is open here: the other actions change the project\'s search defaults. Nothing was changed.',
      );
    }
    if (args[PUBLIC_CHATS_PARAM] !== undefined) {
      throw new McpToolError("invalid_argument", `${PUBLIC_CHATS_PARAM} is not open to a harness.`);
    }
    const params: Record<string, unknown> = Object.fromEntries(
      Object.entries(args).filter(([name]) => !FIELDS_LEFT_OUT.has(name)),
    );
    // Pointers only, whatever was asked.
    params.attach = [];
    const config = loadConfig();
    const tool = createContextSearchTool(
      actor.agentId,
      resolveAgentWorkspaceDir(config, actor.agentId),
      actor.starterSessionKey,
      { config, senderIsOwner: false },
    );
    return { text: textOf(await tool.execute("", params)) };
  },
};
