/**
 * The Connections page's methods, over the same runtime the `connections` agent
 * tool uses, so a connection made either way shows in both. Secrets never pass
 * through here: the page captures a client secret into Vault and sends its reference.
 */
import { resolveConnectionCallbackUrl } from "../../connections/callback-url.js";
import { CHANNEL_CONNECT_PACKS } from "../../connections/channel-packs.js";
import { connectionOwnerAgentId } from "../../connections/owner-agent.js";
import { CONNECTIONS_PAGE_SESSION, getGatewayConnectionRuntime } from "../../connections/runtime.js";
import { withFreeSecretNames } from "../../connections/secret-names.js";
import type { ConnectionCallerContext, ConnectionRuntime } from "../../connections/types.js";
import type { VaultRef } from "../../vault/types.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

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

function refuse(respond: RespondFn, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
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
    refuse(respond, error instanceof Error ? error.message : "The connection request failed.");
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
  "connections.catalogue": async ({ respond }) => {
    await answer(respond, async (runtime) => ({
      adapters: withFreeSecretNames(await runtime.catalogue(), await runtime.list().catch(() => [])),
      signIn: signIn(),
      channelForms: CHANNEL_CONNECT_PACKS,
      // The agent a secret captured on the page is saved for, so it can use the connection after.
      ownerAgentId: connectionOwnerAgentId(),
    }));
  },
  "connections.list": async ({ params, respond }) => {
    const projectId = text(record(params).projectId);
    await answer(respond, async (runtime) => ({
      connections: await runtime.list(projectId ? { projectId } : {}),
    }));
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
    if (!adapter || !credentialItemId) {
      refuse(respond, "adapter and credentialItemId are required");
      return;
    }
    await answer(
      respond,
      async (runtime) =>
        await runtime.start({
          adapter,
          credentialRef: vaultRef(credentialItemId),
          options: record(input.options),
          caller: pageCaller(),
        }),
    );
  },
  "connections.disconnect": async ({ params, respond }) => {
    const input = record(params);
    const adapter = text(input.adapter);
    const itemId = text(input.itemId);
    if (!adapter || !itemId) {
      refuse(respond, "adapter and itemId are required");
      return;
    }
    await answer(
      respond,
      async (runtime) => await runtime.disconnect({ adapter, credentialRef: vaultRef(itemId), caller: pageCaller() }),
    );
  },
};
