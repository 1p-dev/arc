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

const IN_PROCESS_CREDENTIAL_KEY = Symbol.for("player-one.gatewayInProcessCredential");

export type InProcessGatewayCredential = Readonly<{ token?: string; password?: string }>;

type CredentialRecord = { pid: number; credential: InProcessGatewayCredential }; // secret-scan-ok: a type, not a value

type CredentialStore = typeof globalThis & { [IN_PROCESS_CREDENTIAL_KEY]?: CredentialRecord };

function store(): CredentialStore {
  return globalThis as CredentialStore;
}

/** Called by the gateway with the auth it resolved at boot. */
export function publishInProcessGatewayCredential(auth: { token?: string; password?: string }): void {
  store()[IN_PROCESS_CREDENTIAL_KEY] = {
    pid: process.pid,
    credential: Object.freeze({ token: auth.token, password: auth.password }), // secret-scan-ok: the resolved auth, not a literal
  };
}

/** Called when the gateway lifecycle that published it ends. */
export function clearInProcessGatewayCredential(): void {
  delete store()[IN_PROCESS_CREDENTIAL_KEY];
}

/** The running gateway's credential, or undefined outside a live gateway process. */
export function readInProcessGatewayCredential(): InProcessGatewayCredential | undefined {
  const record = store()[IN_PROCESS_CREDENTIAL_KEY];
  if (!record || record.pid !== process.pid || !isGatewayProcess()) {
    return undefined;
  }
  return record.credential;
}
