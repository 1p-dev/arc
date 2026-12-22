import type { IncomingMessage, ServerResponse } from "node:http";
import {
  killControlledSubagentRun,
  killSubagentRunAdmin,
  resolveSubagentController,
  sessionRunViewForKey,
} from "../agents/subagent-control.js";
import { getSubagentRunByChildSessionKey } from "../agents/subagent-registry.js";
import { REQUESTER_SESSION_KEY_HEADER, readWireHeader } from "../canon/wire-headers.js";
import { loadConfig } from "../config/config.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { sendGatewayAuthFailure, sendJson, sendMethodNotAllowed } from "./http-common.js";
import { getBearerToken, wireHeaderReader } from "./http-utils.js";
import { ADMIN_SCOPE, WRITE_SCOPE, authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { isDirectLoopbackRequest } from "./net.js";
import { ENGRAM_SESSION_READ_ONLY_ERROR, isReservedEngramSession } from "./server-methods/reserved-engram-session.js";
import { loadSessionEntry } from "./session-utils.js";

function canBearerTokenKillSessions(token: string | undefined, authOk: boolean): boolean {
  if (!token || !authOk) {
    return false;
  }

  // Authenticated HTTP bearer requests are operator-authenticated control-plane
  // calls, so treat them as carrying the standard write/admin operator scopes.
  const bearerScopes = [ADMIN_SCOPE, WRITE_SCOPE];
  return (
    authorizeOperatorScopesForMethod("sessions.delete", bearerScopes).allowed ||
    authorizeOperatorScopesForMethod("sessions.abort", bearerScopes).allowed
  );
}

function resolveSessionKeyFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/sessions\/([^/]+)\/kill$/);
  if (!match) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(match[1] ?? "").trim();
    return decoded || null;
  } catch {
    return null;
  }
}

export async function handleSessionKillHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
  },
): Promise<boolean> {
  const cfg = loadConfig();
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const sessionKey = resolveSessionKeyFromPath(url.pathname);
  if (!sessionKey) {
    return false;
  }

  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }

  const trustedProxies = opts.trustedProxies ?? cfg.gateway?.trustedProxies;
  const allowRealIpFallback = opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback;
  const token = getBearerToken(req);
  const authResult = await authorizeHttpGatewayConnect({
    auth: opts.auth,
    connectAuth: token ? { token, password: token } : null,
    req,
    trustedProxies,
    allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authResult.ok) {
    sendGatewayAuthFailure(res, authResult);
    return true;
  }

  const { entry, canonicalKey } = loadSessionEntry(sessionKey);
  if (!entry) {
    sendJson(res, 404, {
      ok: false,
      error: {
        type: "not_found",
        message: `Session not found: ${sessionKey}`,
      },
    });
    return true;
  }
  if (isReservedEngramSession({ sessionKey: canonicalKey, config: cfg })) {
    sendJson(res, 409, {
      ok: false,
      error: {
        type: "invalid_request",
        message: ENGRAM_SESSION_READ_ONLY_ERROR,
      },
    });
    return true;
  }

  const requesterSessionKey = readWireHeader(wireHeaderReader(req), REQUESTER_SESSION_KEY_HEADER);
  // Gateway HTTP auth already passed above. Read local-admin status from the
  // socket alone so direct host callers still count as local behind a loopback
  // reverse proxy in `gateway.trustedProxies`, while proxied requests with
  // forwarding headers stay non-local.
  const allowLocalAdminKill = isDirectLoopbackRequest(req);
  const allowBearerOperatorKill = canBearerTokenKillSessions(token, authResult.ok);

  if (!requesterSessionKey && !allowLocalAdminKill && !allowBearerOperatorKill) {
    sendJson(res, 403, {
      ok: false,
      error: {
        type: "forbidden",
        message:
          "Session kills require a local admin request, requester session ownership, or an authorized operator token.",
      },
    });
    return true;
  }

  const allowAdminKill = allowLocalAdminKill || allowBearerOperatorKill;

  let killed = false;
  // Whether the session was ended though no turn of it was running: a kill of an idle one.
  let ended: boolean | undefined;
  if (!allowAdminKill && requesterSessionKey) {
    // A teammate's start is not in the registry: its own row stands for the run,
    // and the controller's reach decides, as for a registry run.
    const runEntry =
      getSubagentRunByChildSessionKey(canonicalKey) ?? sessionRunViewForKey({ cfg, sessionKey: canonicalKey });
    if (runEntry) {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: requesterSessionKey }),
        entry: runEntry,
      });
      if (result.status === "forbidden") {
        sendJson(res, 403, {
          ok: false,
          error: {
            type: "forbidden",
            message: result.error,
          },
        });
        return true;
      }
      killed = result.status === "ok";
    }
  } else {
    const result = await killSubagentRunAdmin({
      cfg,
      sessionKey: canonicalKey,
    });
    killed = result.killed;
    ended = "ended" in result ? result.ended : undefined;
  }

  sendJson(res, 200, {
    ok: true,
    killed,
    ...(ended !== undefined ? { ended } : {}),
  });
  return true;
}
