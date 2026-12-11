// Agent-facing webhook tool (Plan 04, slice 2.3). Lets an owner agent create a
// persistent inbound webhook ("give me a URL; POST to it -> message me / run a
// turn"), list existing endpoints, and revoke one it owns. Thin wrapper over the
// runtime verbs (webhook.create / webhook.list / webhook.endpoint.revoke); all
// policy (capability gate, abuse guard, auth) lives runtime-side.

import { Type } from "@sinclair/typebox";
import { resolveSessionAgentId } from "../agent-scope.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringParam } from "./common.js";
import { callGatewayTool, readGatewayCallOptions, type GatewayCallOptions } from "./gateway.js";

export type WebhookToolOptions = { agentSessionKey?: string };
export type WebhookToolDeps = { callGatewayTool?: typeof callGatewayTool };

const WEBHOOK_TOOL_ACTIONS = ["create", "list", "revoke"] as const;

const WebhookToolSchema = Type.Object({
  action: stringEnum([...WEBHOOK_TOOL_ACTIONS], {
    description: "create a webhook, list existing endpoints, or revoke one by id.",
  }),
  name: Type.Optional(
    Type.String({
      description:
        "create: optional URL path segment. Omit for a random unguessable one (recommended unless a provider needs a fixed path).",
    }),
  ),
  kind: optionalStringEnum(["notify", "agent_turn"], {
    description:
      "create: notify = render a message and deliver to a channel (no LLM); agent_turn = run one isolated agent turn on the payload.",
  }),
  target: Type.Optional(
    Type.Object(
      {
        channel: Type.Optional(Type.String()),
        to: Type.Optional(Type.String()),
        accountId: Type.Optional(Type.String()),
        messageTemplate: Type.Optional(Type.String({ description: "notify: e.g. '{{payload.text}}'" })),
        textTemplate: Type.Optional(Type.String()),
        agentId: Type.Optional(Type.String({ description: "agent_turn: which agent runs" })),
        projectId: Type.Optional(
          Type.String({
            description:
              "agent_turn: optional Project ID to file the hook session in (must be a Project the target agent belongs to; defaults to the creating chat's Project or a single-Project agent's own Project).",
          }),
        ),
        message: Type.Optional(Type.String({ description: "agent_turn: the turn prompt" })),
        deliver: Type.Optional(Type.Boolean()),
      },
      {
        additionalProperties: true,
        description:
          "create: delivery/dispatch target. Must resolve to a CONFIGURED channel/recipient (free-form addresses are rejected).",
      },
    ),
  ),
  auth: Type.Optional(
    Type.Object(
      {
        mode: stringEnum(["path"]),
      },
      {
        additionalProperties: false,
        description:
          "create: path auth only. Omit name to mint an unguessable path. Signed provider webhooks use a persistent Flowdown webhook with a native vault reference.",
      },
    ),
  ),
  expiresMs: Type.Optional(Type.Number({ description: "create: auto-revoke after this many ms" })),
  ipAllowlist: Type.Optional(
    Type.Array(Type.String(), { description: "create: CIDR/IP allowlist; empty = any source" }),
  ),
  id: Type.Optional(Type.String({ description: "revoke: the endpoint id (whk_...)" })),
  reason: Type.Optional(Type.String()),
});

export function createWebhookTool(opts?: WebhookToolOptions, deps?: WebhookToolDeps): AnyAgentTool {
  const callGateway = deps?.callGatewayTool ?? callGatewayTool;
  return {
    label: "Webhook",
    name: "webhook",
    ownerOnly: true,
    description:
      "Create and manage inbound webhooks. Actions: create, list, revoke. create({kind,target,name?,auth?,expiresMs?,ipAllowlist?}) mints a persistent URL -- kind:notify delivers a rendered message to a channel, kind:agent_turn runs one isolated agent turn on the POST body. The delivery target must be an already-configured channel/recipient (free-form addresses are rejected). Agent-created endpoints use path auth; omit name to mint an unguessable path. Signed provider webhooks use a persistent Flowdown webhook with a native vault reference. Requires PLAYER_ONE_PUBLIC_URL on the gateway AND inbound hooks to be enabled -- if they are off, create fails with feature_unavailable and you can switch them on yourself via gateway config.patch on `hooks` after loading the config-safety skills. list shows all endpoints plus whether the subsystem is available; revoke({id}) removes one.",
    parameters: WebhookToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const gatewayOpts: GatewayCallOptions = {
        ...readGatewayCallOptions(params),
        timeoutMs:
          typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : 60_000,
      };
      const agentId = opts?.agentSessionKey ? resolveSessionAgentId({ sessionKey: opts.agentSessionKey }) : undefined;

      switch (action) {
        case "create": {
          const createParams: Record<string, unknown> = {
            kind: params.kind,
            target: params.target ?? {},
          };
          if (typeof params.name === "string") {
            createParams.name = params.name;
          }
          if (params.auth && typeof params.auth === "object") {
            createParams.auth = params.auth;
          }
          if (typeof params.expiresMs === "number") {
            createParams.expiresMs = params.expiresMs;
          }
          if (Array.isArray(params.ipAllowlist)) {
            createParams.ipAllowlist = params.ipAllowlist;
          }
          if (agentId) {
            createParams.agentId = agentId;
            createParams.creator = agentId;
          }
          if (opts?.agentSessionKey) {
            createParams.sessionKey = opts.agentSessionKey;
          }
          return jsonResult(await callGateway("webhook.create", gatewayOpts, createParams));
        }
        case "list":
          return jsonResult(await callGateway("webhook.list", gatewayOpts, {}));
        case "revoke": {
          const id = readStringParam(params, "id", { required: true });
          const revokeParams: Record<string, unknown> = { id };
          if (typeof params.reason === "string") {
            revokeParams.reason = params.reason;
          }
          return jsonResult(await callGateway("webhook.endpoint.revoke", gatewayOpts, revokeParams));
        }
        default:
          return jsonResult({ ok: false, error: `unknown action: ${action}` });
      }
    },
  };
}
