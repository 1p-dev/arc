/**
 * The Connections page's methods, over the same runtime the `connections` agent
 * tool uses, so a connection made either way shows in both. Secrets never pass
 * through here: the page captures a client secret into Vault and sends its reference.
 */
import { loadConfig } from "../../config/config.js";
import { resolveConnectionCallbackUrl } from "../../connections/callback-url.js";
import { CHANNEL_CONNECT_PACKS } from "../../connections/channel-packs.js";
import { connectionUsers } from "../../connections/connection-users.js";
import { bindExistingVaultClientForCustomOAuth } from "../../connections/custom-oauth/adapter.js";
import { ConnectionFailure } from "../../connections/failures.js";
import { connectionOperatorContext } from "../../connections/google-workspace-config.js";
import { connectionOwnerAgentId } from "../../connections/owner-agent.js";
import { CONNECTIONS_PAGE_SESSION, getGatewayConnectionRuntime } from "../../connections/runtime.js";
import { withFreeSecretNames } from "../../connections/secret-names.js";
import type { ConnectionCallerContext, ConnectionRuntime } from "../../connections/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { hasUserPromptCaptureSource } from "../../vault/provenance.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultRef } from "../../vault/types.js";
import { isDirectOperatorChatConnection } from "../operator-chat-connection.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

const log = createSubsystemLogger("connections");

/** The page acts for this installation's default agent, which a connection made here then belongs to. */
function pageCaller(): ConnectionCallerContext {
  return { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: connectionOwnerAgentId() };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "player-one", id };
}

function refuse(respond: RespondFn, message: string, details?: unknown): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, message, details !== undefined ? { details } : undefined),
  );
}

/** Runs one call against the runtime, answering an unavailable service or a failed call in plain words. */
async function answer(respond: RespondFn, call: (runtime: ConnectionRuntime) => Promise<unknown>): Promise<void> {
  const runtime = getGatewayConnectionRuntime();
  if (!runtime) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The connection service is not running."));
    return;
  }
  try {
    respond(true, await call(runtime));
  } catch (error) {
    const details = error instanceof ConnectionFailure ? { code: error.code } : undefined;
    refuse(respond, error instanceof Error ? error.message : "The connection request failed.", details);
  }
}

/** Whether a provider can send a person back here after they sign in, known before anyone starts a form. */
function signIn(): { ready: true } | { ready: false; reason: string } {
  try {
    resolveConnectionCallbackUrl("connections");
    return { ready: true };
  } catch (error) {
    return { ready: false, reason: error instanceof Error ? error.message : "No public address is set." };
  }
}

export const connectionsHandlers: GatewayRequestHandlers = {
  "connections.catalogue": async ({ params, respond }) => {
    const projectId = text(record(params).projectId);
    await answer(respond, async (runtime) => ({
      adapters: withFreeSecretNames(
        await runtime.catalogue(projectId ? { projectId } : {}),
        await runtime.list().catch(() => []),
      ),
      signIn: signIn(),
      channelForms: CHANNEL_CONNECT_PACKS,
      // The agent a secret captured on the page is saved for, so it can use the connection after.
      ownerAgentId: connectionOwnerAgentId(),
    }));
  },
  "connections.list": async ({ params, respond }) => {
    const projectId = text(record(params).projectId);
    await answer(respond, async (runtime) => {
      const config = loadConfig();
      return {
        connections: (await runtime.list(projectId ? { projectId } : {})).map((account) => {
          const usedBy = connectionUsers(config, account.connectionRef.id);
          return usedBy.length > 0 ? { ...account, usedBy } : account;
        }),
      };
    });
  },
  "connections.requirements": async ({ params, respond }) => {
    const input = record(params);
    const adapter = text(input.adapter);
    if (!adapter) {
      refuse(respond, "adapter is required");
      return;
    }
    await answer(respond, async (runtime) => await runtime.requirements({ adapter, options: record(input.options) }));
  },
  "connections.status": async ({ params, respond }) => {
    const input = record(params);
    const adapter = text(input.adapter);
    const connectionId = text(input.connectionId);
    if (!adapter || !connectionId) {
      refuse(respond, "adapter and connectionId are required");
      return;
    }
    await answer(respond, async (runtime) => await runtime.status({ adapter, connectionId, caller: pageCaller() }));
  },
  "connections.start": async ({ params, respond }) => {
    const input = record(params);
    const adapter = text(input.adapter);
    const credentialItemId = text(input.credentialItemId);
    if (!adapter) {
      refuse(respond, "adapter is required");
      return;
    }
    await answer(
      respond,
      async (runtime) =>
        await runtime.start({
          adapter,
          ...(credentialItemId ? { credentialRef: vaultRef(credentialItemId) } : {}),
          options: record(input.options),
          caller: pageCaller(),
        }),
    );
  },
  "connections.disconnect": async ({ params, respond, context }) => {
    const input = record(params);
    const adapter = text(input.adapter);
    const itemId = text(input.itemId);
    const localOnly = input.localOnly === true;
    if (!adapter || !itemId) {
      refuse(respond, "adapter and itemId are required");
      return;
    }
    const users = connectionUsers(loadConfig(), itemId);
    await answer(respond, async (runtime) => {
      const result = await runtime.disconnect({
        adapter,
        credentialRef: vaultRef(itemId),
        caller: pageCaller(),
        ...(localOnly ? { localOnly: true } : {}),
      });
      // An inbox that signed in with this connection holds a session it can no longer renew. Start
      // it again, so it shows that it needs the connection back instead of reading Connected.
      for (const user of users) {
        try {
          await context.stopChannel(user.channel, user.accountId);
          await context.startChannel(user.channel, user.accountId);
        } catch (error) {
          log.warn(
            `evt=connection_user_restart_failed channel=${user.channel} account=${user.accountId}: ${String(error)}`,
          );
        }
      }
      return users.length > 0 ? { ...record(result), restarted: users } : result;
    });
  },
  "connections.vaultClients": async ({ client, respond }) => {
    if (!isDirectOperatorChatConnection(client)) {
      refuse(respond, "Only the operator's Connections page may list Vault OAuth clients.");
      return;
    }
    try {
      const vault = await getVaultService();
      const items = await vault.listItems(connectionOperatorContext());
      const clients = items
        .filter(
          (item) =>
            item.status === "active" &&
            item.expiresAt === undefined &&
            item.metadata.exposure !== "legacy-exposed" &&
            (item.metadata.kind === "credential-bundle" || item.metadata.kind === "secret-text") &&
            hasUserPromptCaptureSource(item.metadata),
        )
        .map((item) => ({
          id: item.id,
          title: item.metadata.title,
          kind: item.metadata.kind,
          ...(item.projectId ? { projectId: item.projectId } : {}),
          updatedAt: item.updatedAt,
        }))
        .toSorted((left, right) => right.updatedAt - left.updatedAt || left.title.localeCompare(right.title));
      respond(true, { items: clients });
    } catch (error) {
      refuse(respond, error instanceof Error ? error.message : "Could not list Vault client items.");
    }
  },
  "connections.bindCustomOAuthClient": async ({ client, params, respond }) => {
    if (!isDirectOperatorChatConnection(client)) {
      refuse(respond, "Only the operator's Connections page may bind a Vault OAuth client.");
      return;
    }
    const input = record(params);
    const sourceItemId = text(input.sourceItemId);
    const clientId = text(input.clientId);
    const config = record(input.config);
    if (!sourceItemId) {
      refuse(respond, "sourceItemId is required");
      return;
    }
    try {
      const vault = await getVaultService();
      const bound = await bindExistingVaultClientForCustomOAuth({
        service: vault,
        sourceItemId,
        ...(clientId ? { clientId } : {}),
        config,
        ownerAgentId: connectionOwnerAgentId(),
      });
      respond(true, bound);
    } catch (error) {
      refuse(respond, error instanceof Error ? error.message : "Could not bind Vault client for custom OAuth.");
    }
  },
};
