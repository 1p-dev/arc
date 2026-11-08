/**
 * `GET|POST /platform/public-url`: the platform reads and sets where this
 * instance is reached from outside (`gateway.publicUrl`, `public-url.ts`).
 *
 * The caller is the platform's cluster agent, inside the cluster, holding the
 * instance's gateway token; the path is outside `/api` and the tenant edge
 * routes it nowhere. It exists so a warm gateway from the platform's pool can
 * be given its owner's address without a redeploy: the write lands through
 * the config transaction, and the gateway then restarts in-process, as a
 * `config.patch` of a `gateway.*` key does, so every reader that took the
 * address at start-up takes the new one.
 *
 * A POST answers 202 before the restart, because the restart ends the request
 * that asked for it. The caller then polls the GET until it reports the new
 * address and the gateway answers its readiness probe.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { SKIP_WRITE, mutateConfigFile } from "../config/mutate.js";
import { scheduleGatewaySigusr1Restart } from "../infra/restart.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { authorizeGatewayBearerRequestOrReply } from "./http-auth-helpers.js";
import { readJsonBodyOrError, sendJson, sendMethodNotAllowed } from "./http-common.js";
import {
  PUBLIC_URL_CONFIG_PATH,
  parsePublicUrl,
  readConfiguredPublicUrl,
  readEnvironmentPublicUrlName,
} from "./public-url.js";

export const PUBLIC_URL_HTTP_PATH = "/platform/public-url";

const MAX_BODY_BYTES = 4 * 1024;

const log = createSubsystemLogger("public-url");

export type PublicUrlHttpDeps = {
  env: NodeJS.ProcessEnv;
  readConfigured: () => string | undefined;
  /** Writes the entry; resolves false when it already held that value and nothing was written. */
  writeConfigured: (url: string) => Promise<boolean>;
  scheduleRestart: (clientIp: string | undefined) => void;
};

const defaultDeps: PublicUrlHttpDeps = {
  env: process.env,
  readConfigured: () => readConfiguredPublicUrl(),
  writeConfigured: async (url) => {
    const result = await mutateConfigFile(
      (config) => {
        const gateway = (config.gateway ??= {});
        if (gateway.publicUrl === url) {
          return SKIP_WRITE;
        }
        gateway.publicUrl = url;
        return true;
      },
      { label: "platform-public-url" },
    );
    return result !== SKIP_WRITE;
  },
  scheduleRestart: (clientIp) => {
    scheduleGatewaySigusr1Restart({
      reason: "platform.public-url",
      audit: { actor: "platform", clientIp, changedPaths: [PUBLIC_URL_CONFIG_PATH] },
    });
  },
};

/** What the GET reports: the address in effect, and which place gave it. */
function describeCurrent(deps: PublicUrlHttpDeps): { publicUrl: string | null; source: "env" | "config" | null } {
  const envName = readEnvironmentPublicUrlName(deps.env);
  if (envName) {
    return { publicUrl: deps.env[envName]?.trim() ?? null, source: "env" };
  }
  const configured = deps.readConfigured();
  return configured ? { publicUrl: configured, source: "config" } : { publicUrl: null, source: null };
}

export async function handlePublicUrlHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
    deps?: PublicUrlHttpDeps;
  },
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== PUBLIC_URL_HTTP_PATH) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    sendMethodNotAllowed(res, "GET, POST");
    return true;
  }
  const authorized = await authorizeGatewayBearerRequestOrReply({
    req,
    res,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    // Setting where the instance answers is never open, whatever the auth mode.
    allowAuthModeNone: false,
  });
  if (!authorized) {
    return true;
  }
  const deps = opts.deps ?? defaultDeps;

  if (req.method === "GET") {
    sendJson(res, 200, describeCurrent(deps));
    return true;
  }

  const body = await readJsonBodyOrError(req, res, MAX_BODY_BYTES);
  if (body === undefined) {
    return true;
  }
  const parsed = parsePublicUrl((body as { url?: unknown } | null)?.url);
  if (!parsed.ok) {
    sendJson(res, 400, { error: "invalid_public_url", message: parsed.reason });
    return true;
  }
  const envName = readEnvironmentPublicUrlName(deps.env);
  if (envName) {
    // The environment wins over the config entry, so writing it would change
    // nothing the instance does; say so rather than report a success.
    sendJson(res, 409, {
      error: "public_url_set_by_environment",
      message: `${envName} sets this instance's public URL and takes precedence over ${PUBLIC_URL_CONFIG_PATH}; remove it from the environment to manage the address here.`,
    });
    return true;
  }

  let changed: boolean;
  try {
    changed = await deps.writeConfigured(parsed.url);
  } catch (error) {
    log.error(`evt=public-url-write-failed error=${error instanceof Error ? error.message : String(error)}`);
    sendJson(res, 500, { error: "config_write_failed", message: "the public URL could not be written to the config" });
    return true;
  }
  if (!changed) {
    sendJson(res, 200, { publicUrl: parsed.url, changed: false, restarting: false });
    return true;
  }
  log.info(`evt=public-url-set url=${parsed.url} restart=scheduled`);
  deps.scheduleRestart(req.socket?.remoteAddress);
  sendJson(res, 202, { publicUrl: parsed.url, changed: true, restarting: true });
  return true;
}
