/**
 * The gateway credential a host shell's CLI reads on a bare-metal install (#786).
 *
 * On a bare-metal tenant the config stores `gateway.auth.token` as a vault
 * reference, and a vault reference resolves only through the gateway's own
 * broker session. A CLI started from a plain host shell has neither that nor
 * `PLAYER_ONE_GATEWAY_TOKEN` (the unit's environment is not the login shell's), so
 * every gateway command stopped and asked for `--token`.
 *
 * The operator chose (option A) a CLI-readable credential for the service user
 * only. No install step can write it: the deploy script and `gateway install`
 * run outside the gateway and cannot resolve the vault reference either. The
 * gateway is the one process that holds the live token, so it writes the file
 * at every boot, when it runs under a systemd unit. Kubernetes tenants are not
 * touched: a pod has no systemd, and a `kubectl exec` shell already carries the
 * token in the container environment from the chart's secret.
 *
 * The file:
 * - lives at `<state dir>/credentials/gateway-cli-token` and holds the token
 *   alone; it mirrors the token the gateway accepted at its last boot, and any
 *   change to `gateway.*` restarts the gateway, which rewrites it;
 * - is mode 0600 (its directory is created 0700), owned by the service user
 *   (the gateway's own uid); the reader refuses a file that is a symlink, is readable by the
 *   group or others, or belongs to another user, the way ssh refuses a
 *   private key with loose permissions;
 * - is removed when the gateway is not in token mode, so no stale secret stays.
 *
 * What it does not change: agent commands run as the service user (the
 * single-user model, 0.3.206), so an agent command can read this file just as
 * it can read the rest of the state directory. Mode 0600 keeps out the host's
 * other users, not the agents.
 *
 * The CLI reads it after flags and the environment, and only for the LOCAL
 * gateway: never for `gateway.mode = remote` or a `--url` target, which must
 * not be sent the local gateway's token. The gateway never reads it.
 *
 * In the main client path (`gateway/call.ts`) the file stands in for the
 * local `gateway.auth.token` reference the CLI could not resolve, not for an
 * environment variable. That is what it is (the value the gateway resolved
 * that reference to), and it holds under either precedence: a command
 * resolving with the unit's environment, as `1p gateway status` does, gets
 * PLAYER_ONE_SERVICE_KIND=gateway and so config-first, where an environment token
 * is refused while the configured reference stays unresolved.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { writeTextAtomic } from "../infra/json-files.js";
import { detectRespawnSupervisor } from "../infra/supervisor-markers.js";
import { readGatewayPasswordEnv, readGatewayTokenEnv } from "./credential-planner.js";

export const CLI_GATEWAY_CREDENTIAL_FILE_MODE = 0o600;
const CLI_GATEWAY_CREDENTIAL_DIR_MODE = 0o700;

export function resolveCliGatewayCredentialPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "credentials", "gateway-cli-token");
}

let warnedPaths: Set<string> | undefined;

function warnOnce(file: string, reason: string): void {
  warnedPaths ??= new Set();
  if (warnedPaths.has(file)) {
    return;
  }
  warnedPaths.add(file);
  console.warn(
    `Ignoring the gateway CLI credential at ${file}: ${reason}. It must be a file only you can read (chmod 600).`,
  );
}

/** The token in the CLI credential file, or undefined when there is no usable file. */
export function readCliGatewayCredential(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = resolveCliGatewayCredentialPath(env);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) {
    warnOnce(file, "it is not a regular file");
    return undefined;
  }
  if ((stat.mode & 0o077) !== 0) {
    warnOnce(file, `its mode ${(stat.mode & 0o777).toString(8)} lets the group or others read it`);
    return undefined;
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    warnOnce(file, "it belongs to another user");
    return undefined;
  }
  try {
    const token = fs.readFileSync(file, "utf8").trim(); // secret-scan-ok: reads the file, not a literal
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The environment a CLI client resolves LOCAL gateway credentials from: the
 * given one, with the credential file's token standing in for an unset
 * `PLAYER_ONE_GATEWAY_TOKEN`. Unchanged when the environment already carries a token
 * or password, inside the gateway process, or when there is no usable file.
 * Never mutates the argument.
 */
export function withCliGatewayCredential(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (readGatewayTokenEnv(env) || readGatewayPasswordEnv(env)) {
    return env;
  }
  const token = readClientCliGatewayCredential(env); // secret-scan-ok: reads the file, not a literal
  return token ? { ...env, PLAYER_ONE_GATEWAY_TOKEN: token } : env;
}

/**
 * The file's token for a CLI client: undefined inside the gateway process,
 * which must keep resolving its own reference and never fall back to a copy
 * of it from an earlier boot.
 */
export function readClientCliGatewayCredential(env: NodeJS.ProcessEnv): string | undefined {
  return isGatewayProcess() ? undefined : readCliGatewayCredential(env);
}

export type CliGatewayCredentialSync = "written" | "removed" | "skipped";

/**
 * Called by the gateway at boot with the auth it resolved. Writes the token
 * for the host shell's CLI when the gateway runs under systemd in token mode,
 * removes the file when it does not use a token, and does nothing at all
 * anywhere else (Kubernetes, launchd, a foreground run).
 */
export async function syncCliGatewayCredential(params: {
  auth: { mode: string; token?: string };
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<CliGatewayCredentialSync> {
  const env = params.env ?? process.env;
  if (detectRespawnSupervisor(env, params.platform ?? process.platform) !== "systemd") {
    return "skipped";
  }
  const file = resolveCliGatewayCredentialPath(env);
  const token = params.auth.mode === "token" ? params.auth.token?.trim() : undefined; // secret-scan-ok: the resolved auth, not a literal
  if (!token) {
    await fs.promises.rm(file, { force: true });
    return "removed";
  }
  await writeTextAtomic(file, `${token}\n`, {
    mode: CLI_GATEWAY_CREDENTIAL_FILE_MODE,
    ensureDirMode: CLI_GATEWAY_CREDENTIAL_DIR_MODE,
  });
  return "written";
}
