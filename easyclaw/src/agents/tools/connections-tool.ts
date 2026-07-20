import { Type } from "@sinclair/typebox";
import { getGatewayConnectionRuntime } from "../../connections/runtime.js";
import type { ConnectionCallerContext, ConnectionRuntime } from "../../connections/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultRef } from "../../vault/types.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, errorResult, jsonResult } from "./common.js";

const CONNECTION_ACTIONS = ["requirements", "start", "status", "disconnect"] as const;
const CONNECTION_ADAPTERS = ["google-workspace"] as const;
const GOOGLE_WORKSPACE_SERVICES = [
  "calendar",
  "docs",
  "drive",
  "gmail",
  "sheets",
  "slides",
  "tasks",
] as const;

const VaultRefSchema = Type.Object(
  {
    source: Type.Literal("vault"),
    provider: Type.Literal("easy"),
    id: Type.String({ minLength: 1, maxLength: 200 }),
  },
  {
    additionalProperties: false,
    description:
      "Native Vault reference returned by a persistent user_prompt secret field. Raw client JSON is never accepted.",
  },
);

const ConnectionsInput = Type.Object(
  {
    action: stringEnum(CONNECTION_ACTIONS, {
      description:
        "requirements returns the tenant callback, APIs and scopes. start consumes a securely captured client reference and returns the Google authorisation URL. status checks an intent or stored connection. disconnect revokes and removes active use while retaining the tenant's OAuth client for reconnection.",
    }),
    adapter: stringEnum(CONNECTION_ADAPTERS, {
      description: "Connection adapter. Google Workspace is the first supported adapter.",
    }),
    services: Type.Optional(
      Type.Array(stringEnum(GOOGLE_WORKSPACE_SERVICES), {
        minItems: 1,
        maxItems: 7,
        uniqueItems: true,
        description: "Google Workspace services needed by this connection.",
      }),
    ),
    access: Type.Optional(
      stringEnum(["readonly", "readwrite"] as const, {
        description:
          "Ask the user to choose. Recommend readwrite for normal day-to-day use; readonly limits Easy to viewing and searching. Pass the user's explicit choice unchanged.",
      }),
    ),
    credentialRef: Type.Optional(VaultRefSchema),
    connectionId: Type.Optional(
      Type.String({
        minLength: 32,
        maxLength: 128,
        description: "Opaque connection intent ID returned by start.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type ConnectionsToolCaller = {
  agentId?: string;
  sessionKey?: string;
  senderIsOwner?: boolean;
  messageChannel?: string;
  agentAccountId?: string;
  messageTo?: string;
  messageThreadId?: string | number;
};

export type ConnectionsToolDependencies = {
  getRuntime?: () => ConnectionRuntime | undefined;
  getProjectId?: (sessionKey: string) => string;
};

function vaultRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.source !== "vault" ||
    record.provider !== "easy" ||
    typeof record.id !== "string" ||
    !record.id.trim() ||
    record.id.trim().length > 200
  ) {
    return undefined;
  }
  return { source: "vault", provider: "easy", id: record.id.trim() };
}

function failure(code: string, message: string, remedy: string, kind: "config" | "policy") {
  return errorResult({
    message: code,
    kind,
    retriable: false,
    remedy,
    tool: "connections",
    details: { message },
  });
}

export function createConnectionsTool(
  caller: ConnectionsToolCaller,
  dependencies: ConnectionsToolDependencies = {},
): AnyAgentTool {
  const getRuntime = dependencies.getRuntime ?? getGatewayConnectionRuntime;
  const getProjectId = dependencies.getProjectId ?? getSessionProjectId;
  return {
    name: "connections",
    label: "Connections",
    ownerOnly: true,
    description:
      "Set up and manage tenant-owned external connections through EasyClaw. Use requirements before guiding setup. Capture client material with a persistent user_prompt secret field, then pass only its native Vault reference to start. EasyClaw owns OAuth state, token exchange, refresh storage, callback delivery and disconnect; never ask for or accept raw tokens, client secrets or authorisation codes in chat.",
    parameters: ConnectionsInput,
    async execute(_id, args) {
      if (caller.agentId !== "main" || caller.senderIsOwner !== true) {
        return failure(
          "access_denied",
          "Connections are restricted to the owner-facing main agent.",
          "Continue in the owner's main chat.",
          "policy",
        );
      }
      const sessionKey = caller.sessionKey?.trim();
      if (!sessionKey) {
        return failure(
          "chat_required",
          "A current chat is required to manage connections.",
          "Continue from the chat that should receive the connection result.",
          "config",
        );
      }

      const runtime = getRuntime();
      if (!runtime) {
        return failure(
          "connection_unavailable",
          "The connection service did not start with this gateway process.",
          "Do not retry in this turn. Report that connections are temporarily unavailable.",
          "config",
        );
      }

      const params = args as Record<string, unknown>;
      const action = typeof params.action === "string" ? params.action : "";
      const adapter = typeof params.adapter === "string" ? params.adapter : "";
      const options = { services: params.services, access: params.access };
      const credentialRef = vaultRef(params.credentialRef);

      try {
        if (action === "requirements") {
          return jsonResult({
            status: "ok",
            ...(await runtime.requirements({ adapter, options })),
          });
        }

        const context: ConnectionCallerContext = {
          sessionKey,
          agentId: caller.agentId,
          projectId: getProjectId(sessionKey),
          origin: {
            provider: caller.messageChannel,
            accountId: caller.agentAccountId,
            to: caller.messageTo,
            threadId: caller.messageThreadId,
          },
        };

        if (action === "start") {
          if (!credentialRef) {
            return failure(
              "credential_ref_required",
              "A native Easy Vault reference is required to start a connection.",
              "Capture the client configuration with a persistent user_prompt secret field and pass its Vault reference.",
              "config",
            );
          }
          return jsonResult({
            status: "ok",
            ...(await runtime.start({ adapter, credentialRef, options, caller: context })),
          });
        }
        if (action === "status") {
          const connectionId =
            typeof params.connectionId === "string" && params.connectionId.trim()
              ? params.connectionId.trim()
              : undefined;
          if (!connectionId && !credentialRef) {
            return failure(
              "connection_id_or_ref_required",
              "A connection ID or native Easy Vault reference is required.",
              "Use the ID returned by start or the Vault reference used for the connection.",
              "config",
            );
          }
          return jsonResult({
            status: "ok",
            connection: await runtime.status({
              adapter,
              connectionId,
              credentialRef,
              caller: context,
            }),
          });
        }
        if (action === "disconnect") {
          if (!credentialRef) {
            return failure(
              "credential_ref_required",
              "A native Easy Vault reference is required to disconnect.",
              "Use the Vault reference associated with the connection.",
              "config",
            );
          }
          return jsonResult({
            status: "ok",
            connection: await runtime.disconnect({ adapter, credentialRef, caller: context }),
          });
        }
        return failure(
          "invalid_action",
          "The requested connection action is invalid.",
          "Use requirements, start, status or disconnect.",
          "config",
        );
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) {
          return failure(
            "vault_access_denied",
            "Vault has not granted this chat permission to use or manage that connection item.",
            "Keep the same Vault reference. Request or restore the required Vault access for this project, then retry only after approval.",
            "policy",
          );
        }
        return failure(
          "connection_failed",
          error instanceof Error ? error.message : "Connection request failed.",
          "Do not retry automatically. Report the failure and wait for operator action.",
          "config",
        );
      }
    },
  };
}
