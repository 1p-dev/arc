import { runHarnessSearch } from "../../search/harness-search.js";
import type { McpSessionToolDefinition } from "../tool-definition.js";
import { mcpErrorOf, sessionSearchShape } from "./search-shape.js";

/**
 * `context_search` for a coding harness: the agent tool itself, run as the
 * harness agent (`actor.agentId`) in its own session (`actor.sessionKey`), so
 * its project scope is that session's (harness agents plan, part 5; Frank,
 * D-4c33c7141a18: the harness "can search what its agent can search"). The search is the one
 * `search/harness-search.ts` runs for both MCP doors; this one's reach is the
 * agent's.
 *
 * WHAT IT REACHES. What its agent can search, and no further: its
 * own memory space, the project's connected sources and code indexes such as
 * `fold:1p`, under the agent source policy the agent tool applies;
 * `sources` narrows within that and never widens it. It never uses the
 * operator key's `memory_search`/`memory_read`, which search every space on
 * the instance. No Fold token reaches the harness.
 *
 * WHAT IT LEAVES OUT. Only searching, `action: "read"`, which opens a via-read
 * row's file through the agent tool's own `handleFoldRead` and its containment,
 * and `action: "named_sources"`, which lists the named-only sources this chat
 * can already search. The management actions change the project's search
 * defaults and are refused, as is `publicChats`. Results are pointers only
 * (`attach: []`, forced). `raw: true` stays.
 */

const STANDING_REFUSAL =
  "This session no longer stands as Player One started it: the session has ended, its starter changed, or its harness was switched off. Nothing was searched.";

const DESCRIPTION =
  "Finds what Arc knows about the work in front of you: memory, past chats and jobs, files, and the code indexes this agent can search. Call it before each new step or file, and again when the task changes. " +
  "Write the brief as you would ask a colleague: what you are doing, what you need, exact names or error text; `query` and `keywords` decide what can be found. " +
  '`sources` narrows to a code index such as ["fold:1p"] or a memory space by its ref. Results are pointers; `action: "read"` with `source` (a row\'s ref), `path` and `lines` opens a hit, and `action: "named_sources"` lists named-only sources this chat can search. `raw: true` is for an exact lookup.';

export const SESSION_CONTEXT_SEARCH_TOOL: McpSessionToolDefinition = {
  name: "context_search",
  description: DESCRIPTION,
  inputSchema: sessionSearchShape(),
  async run(ctx, args) {
    const { actor } = ctx;
    actor.requireStanding(STANDING_REFUSAL);
    const result = await runHarnessSearch(
      { kind: "session", agentId: actor.agentId, sessionKey: actor.sessionKey },
      args,
    ).catch(mcpErrorOf);
    return { text: result.text };
  },
};
