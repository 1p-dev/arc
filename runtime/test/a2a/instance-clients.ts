/**
 * Talking to one instance: an authenticated operator client, and a probe that
 * asks whether an instance would accept a token at all.
 *
 * Both go through `src/gateway/test-helpers.e2e.ts`'s `connectGatewayClient`,
 * which owns the connect protocol and the device-auth payload; nothing here
 * re-implements a handshake.
 */

import path from "node:path";
import { GatewayClient } from "../../src/gateway/client.js";
import { connectGatewayClient } from "../../src/gateway/test-helpers.e2e.js";
import { loadOrCreateDeviceIdentity } from "../../src/infra/device-identity.js";
import { sleep } from "../../src/utils.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  type GatewayClientMode,
  type GatewayClientName,
} from "../../src/utils/message-channel.js";
import { POLL_MS } from "./instance-process.js";

const CONNECT_TIMEOUT_MS = 20_000;
const CONNECT_ATTEMPTS = 3;
const REFUSAL_TIMEOUT_MS = 10_000;
const PROVISION_TIMEOUT_MS = 180_000;
const PROVISION_POLL_MS = 500;

/** The little an instance has to be for these to talk to it. */
export type ConnectTarget = {
  name: string;
  wsUrl: string;
  homeDir: string;
};

/**
 * An operator client bound to a device identity under THIS instance's home.
 *
 * `connectGatewayClient` otherwise derives the identity path from the TEST
 * process's `PLAYER_ONE_STATE_DIR ?? HOME`, so two instances end up talked to by one
 * device and a cross-instance auth assertion proves nothing.
 *
 * Retried, because a gateway that has just come back can answer `/healthz` a
 * moment before it will complete a connect handshake.
 */
export async function connectOperatorClient(params: {
  target: ConnectTarget;
  token: string;
  label?: string;
  clientName?: GatewayClientName;
  mode?: GatewayClientMode;
}): Promise<GatewayClient> {
  const label = params.label ?? "operator";
  const { target } = params;
  const deviceIdentity = loadOrCreateDeviceIdentity(path.join(target.homeDir, `client-${label}.json`));
  let lastError: unknown;
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    try {
      return await connectGatewayClient({
        url: target.wsUrl,
        token: params.token,
        clientName: params.clientName ?? GATEWAY_CLIENT_NAMES.CLI,
        clientDisplayName: `${target.name}-${label}`,
        clientVersion: "1.0.0",
        platform: "test",
        mode: params.mode ?? GATEWAY_CLIENT_MODES.CLI,
        role: "operator",
        deviceIdentity,
        timeoutMs: CONNECT_TIMEOUT_MS,
        timeoutMessage: `timeout connecting ${label} to instance "${target.name}"`,
      });
    } catch (error) {
      lastError = error;
      await sleep(POLL_MS);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * A client's refusal to send while its socket is down. `request` throws it
 * before anything leaves, so the call can be made again on another client
 * without running it twice.
 */
export function isGatewayNotConnected(error: unknown): boolean {
  return error instanceof Error && error.message.includes("gateway not connected");
}

/**
 * The same client in the half-second after its instance restarted: it
 * reconnected on its own, its new socket is OPEN so `request` lets the call
 * out, and the handshake has not finished. The runtime refuses a first frame
 * that is not `connect` ("invalid handshake: first request must be connect")
 * and runs nothing, so the call can be made again on a fresh client
 * (pairing-lifecycle, run 43511748892, straight after `restart()`).
 */
export function isRefusedBeforeConnect(error: unknown): boolean {
  return error instanceof Error && error.message.includes("first request must be connect");
}

/**
 * One RPC on a client a helper keeps and reuses, replaced once if its socket
 * is down or its handshake has not finished.
 *
 * A reused client whose socket closed under it is still reconnecting on its
 * own backoff, which grows to 30 s, when the next call comes. It happens when
 * its instance restarts under it, and when the test process holds its event
 * loop past the gateway's tick: the client's watchdog then closes its own
 * healthy socket ("tick timeout"), and the next call threw "gateway not
 * connected" at once (share-mesh, run 40423722304). A fresh client connects
 * straight away, and its connect is the bound on the wait. Any other failure,
 * including a request that was sent and then lost with its socket, is the
 * caller's to see: it may have run.
 */
export async function requestOnReusedClient<T>(params: {
  /** The kept client, connected first if there is none. */
  client: () => Promise<GatewayClient>;
  /** Stop keeping this client, if it is still the kept one, so `client` connects a fresh one. */
  forget: (dead: GatewayClient) => Promise<void> | void;
  method: string;
  params: Record<string, unknown>;
}): Promise<T> {
  const client = await params.client();
  try {
    return await client.request<T>(params.method, params.params);
  } catch (error) {
    if (!isGatewayNotConnected(error) && !isRefusedBeforeConnect(error)) {
      throw error;
    }
    await params.forget(client);
    // The dead client is dropped whatever its stop says: it is being replaced.
    await client.stopAndWait().catch(() => {});
    return await (await params.client()).request<T>(params.method, params.params);
  }
}

/**
 * Try to open an operator connection with an arbitrary token, and say what
 * happened.
 *
 * It exists so a test can prove an instance REFUSES the other one's token
 * without leaking a client: `connectGatewayClient` rejects its promise on the
 * close but never hands the caller the client it built, so a refused connect
 * has nothing left to stop. This one owns the client and always stops it.
 */
export async function tryConnectWithToken(
  target: ConnectTarget,
  token: string,
  label = "cross-auth",
): Promise<{ accepted: boolean; reason?: string }> {
  type Outcome = { accepted: boolean; reason?: string };
  let settled = false;
  let resolveOnce: (value: Outcome) => void = () => {};
  const outcome = new Promise<Outcome>((resolve) => {
    resolveOnce = resolve;
  });
  const settle = (value: Outcome) => {
    if (settled) {
      return;
    }
    settled = true;
    resolveOnce(value);
  };

  const deviceIdentity = loadOrCreateDeviceIdentity(path.join(target.homeDir, `client-${label}.json`));
  const client = new GatewayClient({
    url: target.wsUrl,
    token,
    connectDelayMs: 0,
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    clientDisplayName: `${target.name}-${label}`,
    clientVersion: "1.0.0",
    platform: "test",
    mode: GATEWAY_CLIENT_MODES.CLI,
    role: "operator",
    deviceIdentity,
    onHelloOk: () => settle({ accepted: true }),
    onConnectError: (error: unknown) => settle({ accepted: false, reason: String(error) }),
    onClose: (code: number, reason: string) => settle({ accepted: false, reason: `closed ${code}: ${reason}` }),
  });
  const timer = setTimeout(() => settle({ accepted: false, reason: "timeout" }), REFUSAL_TIMEOUT_MS);
  timer.unref();
  try {
    client.start();
    return await outcome;
  } finally {
    clearTimeout(timer);
    client.stop();
  }
}

/**
 * Wait until an agent the boot PROVISIONS is in the roster.
 *
 * `/healthz` answers long before an instance has agents, and waiting for `main`
 * does not work: on a fresh home `listAgentIds` answers `["main"]` through the
 * default-id fallback while `agents.list` is still empty, so a test that waits
 * for `main` is satisfied by the fallback and then publishes into the
 * provisioned list, which refuses it as `unknown_agent`. A full boot provisions
 * `general`, `passthrough`, `flowdown-compiler`, `engram` and `coordinator`,
 * and the moment that list is written `main` stops being in it. Wait for
 * `general`. Found by {01}, at the cost of two red runs.
 *
 * Minimal-boot instances never provision, so this is a full-boot helper.
 */
export async function waitForProvisionedAgent(
  instance: { rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>; name: string },
  options?: { agentId?: string; timeoutMs?: number },
): Promise<void> {
  const agentId = options?.agentId ?? "general";
  const deadline = Date.now() + (options?.timeoutMs ?? PROVISION_TIMEOUT_MS);
  let seen: string[] = [];
  while (Date.now() < deadline) {
    try {
      const listed = await instance.rpc<{ agents?: Array<{ id?: string }> }>("agents.list", {});
      seen = (listed.agents ?? []).map((agent) => String(agent.id));
      if (seen.includes(agentId)) {
        return;
      }
    } catch {
      // The instance restarts itself once during a first full boot; an RPC
      // across that window fails and the next one succeeds.
    }
    await sleep(PROVISION_POLL_MS);
  }
  throw new Error(
    `instance "${instance.name}" never provisioned "${agentId}"; roster was [${seen.join(", ")}]. ` +
      'A roster of only ["main"] means the default-id fallback, not a provisioned agent.',
  );
}

/**
 * First-run setup seeds `modelNews.seenRevision` (onboarding-complete.ts), so a person who finished it has no news to
 * read. An instance that skips setup has none seeded, and "Model updates" opens over the page a browser test drives.
 * This marks the catalogue's news seen, as setup would.
 */
export async function markModelNewsSeen(instance: {
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
}): Promise<void> {
  const { revision } = await instance.rpc<{ revision?: number }>("models.news", { since: 0 });
  if (typeof revision === "number") {
    await instance.rpc("ui.prefs.set", { prefs: { "modelNews.seenRevision": revision } });
  }
}

/**
 * An operator client for a SIGNED-IN browser device: what a password re-check
 * needs. The instance must boot with a seed user (`PLAYER_ONE_SEED_USERNAME` and
 * `PLAYER_ONE_SEED_PASSWORD`, the platform's own variables). This signs in through
 * `POST /api/auth/login` with the device id of the identity the client then
 * presents on the handshake, exactly as the browser does, so the runtime finds
 * the user behind the connection by its device.
 */
export async function connectSignedInOperator(params: {
  target: ConnectTarget & { httpUrl: string };
  token: string;
  username: string;
  password: string;
  label?: string;
}): Promise<GatewayClient> {
  const label = params.label ?? "signed-in";
  const deviceIdentity = loadOrCreateDeviceIdentity(path.join(params.target.homeDir, `client-${label}.json`));
  const response = await fetch(`${params.target.httpUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: params.username,
      password: params.password, // secret-scan-ok: test credential plumbing
      deviceId: deviceIdentity.deviceId,
    }),
  });
  if (!response.ok) {
    throw new Error(`instance "${params.target.name}" refused the sign-in: HTTP ${response.status}`);
  }
  // Declare the browser/UI mode this helper stands in for; CLI mode on
  // loopback is marked `localHostOperator` and has download links withheld.
  return await connectOperatorClient({
    target: params.target,
    token: params.token, // secret-scan-ok: test credential plumbing
    label,
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    mode: GATEWAY_CLIENT_MODES.UI,
  });
}
