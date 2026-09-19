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
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../src/utils/message-channel.js";
import { POLL_MS } from "./instance-process.js";

const CONNECT_TIMEOUT_MS = 20_000;
const CONNECT_ATTEMPTS = 3;
const REFUSAL_TIMEOUT_MS = 10_000;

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
 * process's `EASY_STATE_DIR ?? HOME`, so two instances end up talked to by one
 * device and a cross-instance auth assertion proves nothing.
 *
 * Retried, because a gateway that has just come back can answer `/healthz` a
 * moment before it will complete a connect handshake.
 */
export async function connectOperatorClient(params: {
  target: ConnectTarget;
  token: string;
  label?: string;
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
        clientName: GATEWAY_CLIENT_NAMES.CLI,
        clientDisplayName: `${target.name}-${label}`,
        clientVersion: "1.0.0",
        platform: "test",
        mode: GATEWAY_CLIENT_MODES.CLI,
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
