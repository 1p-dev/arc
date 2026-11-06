import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import { GOOGLE_WORKSPACE_SERVICES } from "../../connections/google-workspace-config.js";
import { CONNECTIONS_PAGE_PATH, getGatewayConnectionRuntime } from "../../connections/runtime.js";
import type { ConnectionCallerContext, ConnectionRef, ConnectionRuntime } from "../../connections/types.js";
import { getSessionProjectId } from "../../projects/store.js";
import { formCard, type FormCardSource } from "../../ui-cards/form-card.js";
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultRef } from "../../vault/types.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, errorResult, jsonResult } from "./common.js";

/**
 * Each adapter's setup steps with their form as a ready card (`ui-cards/form-card.ts`): the `ui_show`
 * arguments the agent passes as they are, so a setup form is never rebuilt by hand.
 */
function withSetupCards<T>(adapters: T): T {
  if (!Array.isArray(adapters)) {
    return adapters;
  }
  return adapters.map((adapter) => {
    const steps = (adapter as { setup?: { steps?: unknown } })?.setup?.steps;
    if (!Array.isArray(steps)) {
      return adapter;
    }
    const setup = (adapter as { setup: Record<string, unknown> }).setup;
    return {
      ...adapter,
      setup: {
        ...setup,
        steps: steps.map((step) =>
          step && typeof step === "object" && (step as { form?: unknown }).form
            ? { ...step, card: formCard((step as { form: FormCardSource }).form) }
            : step,
        ),
      },
    };
  }) as T;
}

const CONNECTION_ACTIONS = ["list", "catalogue", "requirements", "start", "status", "disconnect"] as const;

const VaultRefSchema = Type.Object(
  {
    source: Type.Literal("vault"),
    provider: Type.Literal("player-one"),
    id: Type.String({ minLength: 1, maxLength: 200 }),
  },
  {
    additionalProperties: false,
    description:
      "Native Vault reference from the secret field of the setup form card. Raw client JSON is never accepted.",
  },
);

const ConnectionRefSchema = Type.Object(
  {
    source: Type.Literal("connection"),
    provider: Type.Literal("player-one"),
    adapter: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9-]*$" }),
    id: Type.String({ minLength: 1, maxLength: 200 }),
  },
  {
    additionalProperties: false,
    description: "Stable connection reference returned after setup. It contains no credential material.",
  },
);

const ConnectionsInput = Type.Object(
  {
    action: stringEnum(CONNECTION_ACTIONS, {
      description:
        "list says what is connected and what each connection gives, and any agent may ask. catalogue lists connection adapters and their setup steps, each with its form as a ready card: show it with ui_show, passing the step's card as it is. requirements resolves tenant-specific setup facts such as callbacks and scopes. start consumes a securely captured client reference. status checks an intent or stored connection. disconnect revokes active use while retaining reusable client setup where the adapter supports it.",
    }),
    adapter: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        pattern: "^[a-z0-9][a-z0-9-]*$",
        description:
          "Adapter id from catalogue. A status or disconnect call may instead use the adapter embedded in connectionRef.",
      }),
    ),
    options: Type.Optional(
      Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Unknown(), {
        maxProperties: 32,
        description: "Adapter options collected from the manifest form.",
      }),
    ),
    services: Type.Optional(
      Type.Array(stringEnum(GOOGLE_WORKSPACE_SERVICES), {
        minItems: 1,
        maxItems: GOOGLE_WORKSPACE_SERVICES.length,
        uniqueItems: true,
        description:
          "Google Workspace services needed by this connection. admin (the Admin SDK: users, groups, members, devices and org units, audit and usage reports, and data transfers) is optional: include it only when the operator explicitly asks for Workspace administration, and say it works only when the connected account is a Workspace admin.",
      }),
    ),
    access: Type.Optional(
      stringEnum(["readonly", "readwrite"] as const, {
        description:
          "Ask the user to choose. Recommend readwrite for normal day-to-day use; readonly limits Player One to viewing and searching. Pass the user's explicit choice unchanged.",
      }),
    ),
    gmailSettings: Type.Optional(
      Type.Boolean({
        description:
          "Google Workspace only, opt-in, off by default. Lets Player One create and change Gmail filters and the vacation reply, which the ordinary Gmail read/write access cannot do. Needs gmail in services and access readwrite. Pass true only when the operator explicitly turned it on; filters can archive, delete or relabel incoming mail. For an existing connection, start again with its same connectionRef: Google keeps the access already granted.",
      }),
    ),
    credentialRef: Type.Optional(VaultRefSchema),
    connectionRef: Type.Optional(ConnectionRefSchema),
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
  /** The mailbox ids of the email channel, which connects outside the connection catalogue. */
  getEmailAccounts?: () => string[];
};

function vaultRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.source !== "vault" ||
    record.provider !== "player-one" ||
    typeof record.id !== "string" ||
    !record.id.trim() ||
    record.id.trim().length > 200
  ) {
    return undefined;
  }
  return { source: "vault", provider: "player-one", id: record.id.trim() };
}

function connectionRef(value: unknown): ConnectionRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.source !== "connection" ||
    record.provider !== "player-one" ||
    typeof record.adapter !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(record.adapter) ||
    typeof record.id !== "string" ||
    !record.id.trim() ||
    record.id.trim().length > 200
  ) {
    return undefined;
  }
  return {
    source: "connection",
    provider: "player-one",
    adapter: record.adapter,
    id: record.id.trim(),
  };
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
  const getEmailAccounts =
    dependencies.getEmailAccounts ??
    (() => {
      const accounts = (loadConfig().channels as { email?: { accounts?: Record<string, unknown> } } | undefined)?.email
        ?.accounts;
      return Object.keys(accounts ?? {});
    });
  return {
    name: "connections",
    label: "Connections",
    ownerOnly: true,
    description:
      "Set up and manage tenant-owned external connections through one runtime-owned catalogue. Start with catalogue, then show each selected adapter setup step at the stated stage with ui_show, passing the step's card as it is (its title, components, data and finalActions). Pass form options through options and only the native Vault reference from its secret field to start. After setup, use the returned stable connectionRef. Player One owns OAuth state, token exchange, refresh storage, destination policy and disconnect; never ask for or accept raw tokens, client secrets or authorisation codes in chat.",
    parameters: ConnectionsInput,
    async execute(_id, args) {
      const requestedAction =
        typeof (args as Record<string, unknown>).action === "string" ? (args as Record<string, unknown>).action : "";
      // Any agent the owner is talking to may see what is connected; setting one up stays with the main agent.
      const readOnly = requestedAction === "list";
      if (caller.senderIsOwner !== true || (caller.agentId !== "main" && !readOnly)) {
        return failure(
          "access_denied",
          "Setting up a connection is restricted to the owner-facing main agent.",
          `Tell the person they can connect it on the Connections page, ${CONNECTIONS_PAGE_PATH}, or in their main chat.`,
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
      const requestedAdapter = typeof params.adapter === "string" ? params.adapter : "";
      const suppliedOptions =
        params.options && typeof params.options === "object" && !Array.isArray(params.options)
          ? (params.options as Record<string, unknown>)
          : {};
      const options = {
        ...suppliedOptions,
        ...(params.services === undefined ? {} : { services: params.services }),
        ...(params.access === undefined ? {} : { access: params.access }),
        ...(params.gmailSettings === undefined ? {} : { gmailSettings: params.gmailSettings }),
      };
      const semanticRef = connectionRef(params.connectionRef);
      const adapter = requestedAdapter || semanticRef?.adapter || "";
      const credentialRef =
        vaultRef(params.credentialRef) ??
        (semanticRef ? { source: "vault" as const, provider: "player-one" as const, id: semanticRef.id } : undefined);

      try {
        if (action === "list") {
          const projectId = getProjectId(sessionKey);
          return jsonResult({
            status: "ok",
            connections: await runtime.list(projectId ? { projectId } : {}),
            emailAccounts: getEmailAccounts(),
            connectPage: CONNECTIONS_PAGE_PATH,
            hint: `Each connection gives what its gives list says. When what you need is not listed, tell the person they can connect it on the Connections page, ${CONNECTIONS_PAGE_PATH}.`,
          });
        }
        if (action === "catalogue") {
          return jsonResult({
            status: "ok",
            adapters: withSetupCards(await runtime.catalogue(requestedAdapter ? { adapter } : {})),
          });
        }
        if (!adapter) {
          return failure(
            "adapter_required",
            "A connection adapter is required for this action.",
            "Use catalogue and pass the selected adapter id unchanged.",
            "config",
          );
        }
        if (semanticRef && semanticRef.adapter !== adapter) {
          return failure(
            "connection_adapter_mismatch",
            "The connection reference belongs to a different adapter.",
            "Pass the adapter embedded in connectionRef unchanged.",
            "config",
          );
        }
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
              "A native Player One Vault reference is required to start a connection.",
              "Capture the client configuration with the setup form card's secret field and pass its Vault reference.",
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
              "A connection ID or native Player One Vault reference is required.",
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
              "A native Player One Vault reference is required to disconnect.",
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
