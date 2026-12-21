/**
 * The credential the running gateway accepts, for clients inside its own
 * process.
 *
 * A channel's exec-approval client (Telegram, Discord) connects back to the
 * gateway it runs in. It used to resolve the gateway's credential the way a
 * CLI does, from the config, and on a secret-ref install that fails: the
 * gateway process resolves `gateway.auth.token` as config-first, a vault
 * reference has no resolver on that path, and the client threw
 * `GatewaySecretRefUnavailableError` while the gateway itself was running on
 * the credential it had resolved at boot (mai, 2026-09-27; the throw took the
 * Telegram channel down with it). The gateway already knows the answer, so it
 * publishes it here once at boot and the in-process clients read it: the same
 * credential, resolved once, the same way.
 *
 * Held on `globalThis` under a registered symbol, as the process-ownership
 * record is, so a second copy of this module (a plugin-SDK chunk) reads the
 * value the gateway's copy wrote. Keyed to the pid, and read only while this
 * process owns a gateway lifecycle, so a value from a lifecycle that has
 * ended is never offered.
 */

import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { isLoopbackHost } from "./net.js";

const IN_PROCESS_CREDENTIAL_KEY = Symbol.for("player-one.gatewayInProcessCredential");

export type InProcessGatewayCredential = Readonly<{ token?: string; password?: string }>;

type CredentialRecord = { pid: number; port?: number; credential: InProcessGatewayCredential }; // secret-scan-ok: a type, not a value

type CredentialStore = typeof globalThis & { [IN_PROCESS_CREDENTIAL_KEY]?: CredentialRecord };

function store(): CredentialStore {
  return globalThis as CredentialStore;
}

/**
 * Called by the gateway with the auth it resolved at boot, and the port it
 * listens on (which lets a client tell its own gateway from another one on
 * the same host).
 */
export function publishInProcessGatewayCredential(auth: { token?: string; password?: string }, port?: number): void {
  store()[IN_PROCESS_CREDENTIAL_KEY] = {
    pid: process.pid,
    ...(typeof port === "number" && Number.isInteger(port) && port > 0 ? { port } : {}),
    credential: Object.freeze({ token: auth.token, password: auth.password }), // secret-scan-ok: the resolved auth, not a literal
  };
}

function readLiveRecord(): CredentialRecord | undefined {
  const record = store()[IN_PROCESS_CREDENTIAL_KEY];
  if (!record || record.pid !== process.pid || !isGatewayProcess()) {
    return undefined;
  }
  return record;
}

function urlPort(url: URL): number | undefined {
  if (url.port) {
    return Number(url.port);
  }
  if (url.protocol === "ws:") {
    return 80;
  }
  if (url.protocol === "wss:") {
    return 443;
  }
  return undefined;
}

/**
 * The token a client inside the gateway process presents on the WebSocket
 * upgrade when it connects back to this same gateway, so the gateway gives it
 * the longer loopback handshake window (`isLoopbackGatewayTokenUpgrade`).
 *
 * It is the token the gateway resolved at boot, the very value the server
 * compares the header against, so the two sides never resolve it twice and
 * never disagree. Returned only for a loopback URL on this gateway's own
 * port: another gateway on the same host never receives it. The header grants
 * time, never access; the `connect` frame's auth still decides who gets in.
 */
export function readInProcessGatewayUpgradeToken(url: string): string | undefined {
  const record = readLiveRecord();
  const token = record?.credential.token?.trim(); // secret-scan-ok: reads the published value, not a literal
  if (!record || record.port === undefined || !token) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!isLoopbackHost(parsed.hostname) || urlPort(parsed) !== record.port) {
    return undefined;
  }
  return token;
}

/** Called when the gateway lifecycle that published it ends. */
export function clearInProcessGatewayCredential(): void {
  delete store()[IN_PROCESS_CREDENTIAL_KEY];
}

/** The running gateway's credential, or undefined outside a live gateway process. */
export function readInProcessGatewayCredential(): InProcessGatewayCredential | undefined {
  return readLiveRecord()?.credential;
}
