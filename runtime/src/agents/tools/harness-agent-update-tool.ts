/**
 * Tool: harness_agent_update -- the agent equivalent of the Harness settings on
 * a harness agent's page (round brief, milestone 4). One check for both,
 * `agents/agent-harness/update.ts`: the gates a creation has, and nothing an
 * agent may not widen (letting a read-only agent change anything again, an MCP
 * server that needs a secret, the computer it runs on), which stay the
 * operator's on the page.
 *
 * What the agent may change (`mayChange`: nothing, its folder or anything) an
 * agent may widen from its folder to anything on this installation; on a
 * paired computer that widening puts a card to the operator, and the tool
 * answers `pending` with the card's request id, having written nothing.
 *
 * Registered in TOOLS_PROVISIONING (owner tier, never sandbox-reachable),
 * beside agent_profile_update.
 */

import { CREATABLE_HARNESSES } from "../agent-harness/creatable.js";
import { rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { HARNESS_CHANGE_SCOPES } from "../agent-harness/scope.js";
import { defaultHarnessUpdateDeps } from "../agent-harness/update-deps.js";
import { updateHarnessAgent } from "../agent-harness/update.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

export function createHarnessAgentUpdateTool(ctx: {
  sessionKey?: string;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
}) {
  return {
    name: "harness_agent_update",
    label: "Change Harness Agent",
    description:
      "Changes a harness agent's settings (agents_list shows them as its harness): account, what it may change, its default model, the models it may use, its default effort, its MCP servers and its routing profile. Only what you pass changes. mayChange is nothing (read-only), folder (its own folder) or anything (install tools and change any file, its sandbox off). On this installation you may give anything, since the container is the limit; on a paired computer it waits for the operator's yes on a card (give a reason, and pass mayChange alone): the answer is pending with a request id, nothing changes until they answer, and you are told the answer. Letting a read-only agent change anything again, the computer it runs on and an MCP server that needs a secret are the operator's, on the agent's page. Its harness stays the one it was made on. Its sessions take a change when they next start.",
    parameters: {
      type: "object",
      required: ["agentId", "harness"],
      properties: {
        agentId: { type: "string", description: "Id of the harness agent to change." },
        reason: {
          type: "string",
          description: "Why, one sentence the operator reads on the card, when the change waits for their yes.",
        },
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
          editor: { kind: "agent", sessionKey: ctx.sessionKey, runId: ctx.runId },
          ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
          ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
        },
        defaultHarnessUpdateDeps(),
      );
      if (!result.ok) {
        return jsonText({ updated: false, error: result.error, message: result.message });
      }
      if (result.asked) {
        // On the operator's card: nothing was written, announced or ended, and the answer comes as a turn of its own.
        return jsonText({
          updated: false,
          status: "pending",
          requestId: result.asked.requestId,
          question: result.asked.question,
          ...(result.asked.alreadyAsked ? { alreadyAsked: true } : {}),
          message: result.asked.message,
          agentId: result.agentId,
          harness: rosterHarnessOf(result.harness),
          changed: [],
        });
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
