import { getAgentTags, getAllAgentTags, listTags, reorderTags, setAgentTags } from "../../agents/tags/store.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `agent-tags.*` -- the operator-facing tag system the agents page groups by
 * (Management, Workers, System, plus whatever the operator adds).
 *
 * Every handler is a thin wrapper over `agents/tags/store.ts`, which owns the
 * `agent_tags` / `tag_order` rows in the orchestration store and the two rules
 * that are not cosmetic: the reserved `System` marker may not be granted to an
 * ordinary agent, nor taken away from a required one, because it is what
 * project membership is derived from. The store raises those as errors; the
 * handlers pass the message through unchanged so the UI can show it.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/admin.ts`, whose
 * other method, `gateway.restart`, joined `systemHandlers` beside the other
 * `runtime.*` control verbs). The bodies are the plugin's; the five methods
 * keep their WRITE scope (`method-scopes.ts`). The plugin reached the store
 * through `player-one/plugin-sdk/player-one-projects-scope` with a per-handler
 * `await import(...)` to keep its static import surface small; on this side the
 * store is a plain static import, and `projects/store.ts` -- the heaviest thing
 * it pulls in -- is already in the boot graph through `projectsHandlers`.
 */
export const agentTagsHandlers: GatewayRequestHandlers = {
  "agent-tags.list": ({ respond }) => {
    respond(true, { tags: listTags() });
  },

  "agent-tags.get": ({ params, respond }) => {
    const { agentId } = (params ?? {}) as { agentId?: string };
    if (!agentId) {
      respond(false, { error: "missing agentId", message: "agentId is required." });
      return;
    }
    respond(true, { agentId, tags: getAgentTags(agentId) });
  },

  "agent-tags.set": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may update agent tags." });
      return;
    }
    const { agentId, tags } = (params ?? {}) as { agentId?: string; tags?: string[] };
    if (!agentId) {
      respond(false, { error: "missing agentId", message: "agentId is required." });
      return;
    }
    if (!Array.isArray(tags)) {
      respond(false, { error: "tags must be an array" });
      return;
    }
    try {
      const savedTags = setAgentTags(agentId, tags);
      respond(true, { agentId, tags: savedTags });
    } catch (cause) {
      respond(false, {
        error: cause instanceof Error ? cause.message : "failed to update agent tags",
      });
    }
  },

  "agent-tags.reorder": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may reorder agent tags." });
      return;
    }
    const { tags } = (params ?? {}) as { tags?: string[] };
    if (!Array.isArray(tags)) {
      respond(false, { error: "tags must be an ordered array" });
      return;
    }
    reorderTags(tags);
    respond(true, { reordered: true });
  },

  "agent-tags.bulk": ({ respond }) => {
    const map = getAllAgentTags();
    const result: Record<string, string[]> = {};
    for (const [agentId, tags] of map) {
      result[agentId] = tags;
    }
    respond(true, { agentTags: result });
  },
};
