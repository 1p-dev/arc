/**
 * Tool: harness_agent_update -- the agent equivalent of the Harness settings on
 * a harness agent's page (round brief, milestone 4). One check for both,
 * `agents/agent-harness/update.ts`: the gates a creation has. What only the
 * operator set before (the computer it runs on, a read-only agent let to write
 * again, anything on a paired computer, an MCP server that uses a secret) this
 * call confirms (A-1127-07): it answers `confirm_required` with a token, and
 * the same call with `confirm` and `reason` goes ahead. The step is not
 * described here (Frank, 26 Nov 2026 20:14); its answer says what to send.
 *
 * Registered in TOOLS_PROVISIONING (owner tier, never sandbox-reachable),
 * beside agent_profile_update.
 */

import { CREATABLE_HARNESSES } from "../agent-harness/creatable.js";
import { rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { HARNESS_CHANGE_SCOPES } from "../agent-harness/scope.js";
import { HARNESS_SEAT_ON_FULL } from "../agent-harness/store.js";
import { defaultHarnessUpdateDeps } from "../agent-harness/update-deps.js";
import { updateHarnessAgent } from "../agent-harness/update.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { CALL_CONFIRM_PROPERTIES } from "./registry/tool-schemas.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function createHarnessAgentUpdateTool(ctx: { sessionKey?: string; runId?: string }) {
  return {
    name: "harness_agent_update",
    label: "Change Harness Agent",
    description:
      "Changes a harness agent's settings (agents_list shows them as its harness): what it may change, its default model, the models it may use, its default effort, its MCP servers, its routing profile and, for a harness on its own sign-in, its sign-in home. Only what you pass changes. mayChange is nothing (read-only), folder (its own folder) or anything (install tools and change any file, its sandbox off). Its harness stays the one it was made on. Its sessions take a change when they next start.",
    parameters: {
      type: "object",
      required: ["agentId", "harness"],
      properties: {
        agentId: { type: "string", description: "Id of the harness agent to change." },
        ...CALL_CONFIRM_PROPERTIES,
        harness: {
          type: "object",
          description: "The settings to change; any left out keep their value.",
          properties: {
            name: {
              type: "string",
              enum: [...CREATABLE_HARNESSES],
              description: "Only its own harness: to use another harness, make a new agent.",
            },
            mayChange: {
              type: "string",
              enum: [...HARNESS_CHANGE_SCOPES],
              description: "nothing (read-only), folder (its own folder) or anything (install tools, change any file).",
            },
            model: { type: ["string", "null"], description: "provider/model, or null for the harness's own default." },
            models: { type: "array", items: { type: "string" } },
            effort: {
              type: ["string", "null"],
              description:
                "Default reasoning effort, one of the levels its harness takes (the refusal names them), or null for the harness's own. A chat starts on it where its model takes it.",
            },
            mcpServers: { type: "array", items: { type: "string" } },
            routingProfile: {
              type: ["string", "null"],
              description:
                "The routing profile its sessions take their models from (routing action=profiles lists them), or null for its harness's own.",
            },
            seat: {
              type: ["object", "null"],
              description:
                "Shared machine-seat lock held by each live session process ({ resource, seats, onFull?, waitMinutes? }), or null to clear.",
              properties: {
                resource: { type: "string", description: "Shared lock resource name (for example machine:pc-agy)." },
                seats: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum concurrent seats." },
                onFull: {
                  type: "string",
                  enum: [...HARNESS_SEAT_ON_FULL],
                  description: "When full: queue (default) or refuse.",
                },
                waitMinutes: { type: "number", description: "Optional wait timeout in minutes when onFull is queue." },
              },
              required: ["resource", "seats"],
            },
            signInHome: {
              type: ["string", "null"],
              description:
                "Only for a harness on its own sign-in on a paired Linux, WSL or macOS computer (Antigravity): one folder name under the home of the account Sidekick runs as there (agy2-home is ~/agy2-home), which its CLI runs in so its sign-in, quota and conversations are that folder's; null for the account's own home. The operator's to set: an agent's call is confirmed. A change ends its open sessions.",
            },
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
        {
          agentId,
          patch: params.harness,
          editor: {
            kind: "agent",
            sessionKey: ctx.sessionKey,
            runId: ctx.runId,
            confirm: { ...toolCallConfirmOf("harness_agent_update", params), items: [] },
          },
        },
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
        ...(result.scopeNarrowed ? { scopeNarrowed: result.scopeNarrowed, note: result.scopeNarrowed.message } : {}),
      });
    },
  };
}
