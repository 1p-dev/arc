/**
 * A connection that stands in for the PERSON at the Connections page.
 *
 * `{07}`'s operator client connects as `mode: "cli"`, which is right for
 * everything a test drives on an operator's behalf -- and is exactly what
 * section 01's two human-only methods now refuse. `a2a.pair.code` and
 * `a2a.pair.approve` are a person reading a code out and another person typing
 * it in; the runtime reads `client.mode` and turns away a connection that
 * declares itself automation (the independent review of chunks B and C traced
 * `1p gateway call` reaching both with the CLI's default operator scopes).
 *
 * So a test that stands in for the two PEOPLE opens a client that says so. It
 * is the same handshake through the same helper as the fixture's, with the mode
 * a browser sends and its own device identity under the instance's home.
 *
 * WHAT THIS IS NOT. It is not a way past the gate: the gate is advisory and
 * says so in its own docstring, because `mode` is self-declared. It is a test
 * telling the truth about which of the two kinds of caller it is playing.
 */

import path from "node:path";
import type { GatewayClient } from "../../src/gateway/client.js";
import { connectGatewayClient } from "../../src/gateway/test-helpers.e2e.js";
import { loadOrCreateDeviceIdentity } from "../../src/infra/device-identity.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../src/utils/message-channel.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

const clients = new WeakMap<PlayerOneInstance, Promise<GatewayClient>>();

/** One person-shaped client per instance, reused across calls. */
async function personClient(instance: PlayerOneInstance): Promise<GatewayClient> {
  let pending = clients.get(instance);
  if (!pending) {
    pending = connectGatewayClient({
      url: instance.wsUrl,
      token: instance.gatewayToken,
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientDisplayName: `${instance.name}-person`,
      clientVersion: "1.0.0",
      platform: "test",
      mode: GATEWAY_CLIENT_MODES.UI,
      role: "operator",
      deviceIdentity: loadOrCreateDeviceIdentity(path.join(instance.homeDir, "client-person.json")),
      timeoutMs: 20_000,
      timeoutMessage: `timeout connecting the person's client to "${instance.name}"`,
    });
    clients.set(instance, pending);
  }
  return await pending;
}

/**
 * Make one RPC as the person at the page.
 *
 * Only the two human-only calls need it. Everything else in a pairing is
 * management, which an agent may do under its operator's authority, and those
 * keep going through the fixture's own client.
 */
export async function personRpc<T = unknown>(
  instance: PlayerOneInstance,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const client = await personClient(instance);
  try {
    return await client.request<T>(method, params);
  } catch (error) {
    // AN INSTANCE THAT RESTARTED UNDER THIS CLIENT. Its socket died with the
    // old process and it is still reconnecting on its own backoff when the
    // next call comes, which throws before anything is sent. A person reloads
    // the page: a fresh client, once. `pairing-lifecycle` met this straight
    // after `restart()` in CI (run 36194571024).
    if (!(error instanceof Error) || !error.message.includes("gateway not connected")) {
      throw error;
    }
    // The old client is dropped whatever its stop says: it is being replaced.
    await stopPersonClient(instance).catch(() => {});
    return await (await personClient(instance)).request<T>(method, params);
  }
}

/** Close a person's client, if this instance has one. Safe to call twice. */
export async function stopPersonClient(instance: PlayerOneInstance): Promise<void> {
  const pending = clients.get(instance);
  if (!pending) {
    return;
  }
  clients.delete(instance);
  const client = await pending.catch(() => null);
  await client?.stopAndWait();
}
