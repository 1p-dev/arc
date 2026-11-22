/**
 * Tool: harness_agent_update -- the agent equivalent of the Harness settings on
 * a harness agent's page (round brief, milestone 4). One check for both,
 * `agents/agent-harness/update.ts`: the gates a creation has, and nothing an
 * agent may not widen (computer reach, letting a read-only agent write, an MCP
 * server that needs a secret, the computer it runs on), which stay the
 * operator's on the page.
 *
 * Registered in TOOLS_PROVISIONING (owner tier, never sandbox-reachable),
 * beside agent_profile_update.
 */

import { CREATABLE_HARNESSES } from "../agent-harness/creatable.js";
import { rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { defaultHarnessUpdateDeps } from "../agent-harness/update-deps.js";
import { updateHarnessAgent } from "../agent-harness/update.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function createHarnessAgentUpdateTool(ctx: { sessionKey?: string; runId?: string }) {
  return {
    name: "harness_agent_update",
    label: "Change Harness Agent",
    description:
      "Changes a harness agent's settings (agents_list shows them as its harness): account, read-only, its default model, the models it may use, its default effort and its MCP servers. Only what you pass changes. Its harness stays the one it was made on: to use another harness, make a new agent. Computer reach, the computer it runs on, letting a read-only agent write again and an MCP server that needs a secret are the operator's, on the agent's page. Its sessions take a change when they next start.",
    parameters: {
      type: "object",
      required: ["agentId", "harness"],
      properties: {
        agentId: { type: "string", description: "Id of the harness agent to change." },
        harness: {
          type: "object",
          description: "The settings to change; any left out keep their value.",
          properties: {
            name: {
              type: "string",
              enum: [...CREATABLE_HARNESSES],
              description: "Only its own harness: to use another harness, make a new agent.",
            },
            account: { type: "string", enum: ["arc", "own"] },
            reach: { type: "string", enum: ["folder", "computer"] },
            readOnly: { type: "boolean" },
            model: { type: ["string", "null"], description: "provider/model, or null for the harness's own default." },
            models: { type: "array", items: { type: "string" } },
            effort: {
              type: ["string", "null"],
              description:
                "Default reasoning effort, one of the levels its harness takes (the refusal names them), or null for the harness's own. A chat starts on it where its model takes it.",
            },
            mcpServers: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
      if (!agentId) {
        return jsonText({ updated: false, error: "invalid_params", message: "agentId is required." });
      }
      const result = await updateHarnessAgent(
        { agentId, patch: params.harness, editor: { kind: "agent", sessionKey: ctx.sessionKey, runId: ctx.runId } },
        defaultHarnessUpdateDeps(),
      );
      if (!result.ok) {
        return jsonText({ updated: false, error: result.error, message: result.message });
      }
      return jsonText({
        updated: result.changed.length > 0,
        agentId: result.agentId,
        harness: rosterHarnessOf(result.harness),
        changed: result.changed,
      });
    },
  };
}
