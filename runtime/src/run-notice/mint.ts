/**
 * A session's run-notice URL: an inbound endpoint of the unified webhook
 * registry (`infra/webhook-endpoints.ts`), kind `session_notice`, bound to the
 * session that mints it and to nothing else. It takes one post (it is revoked
 * once that post is delivered), it expires, and it takes only a small JSON body
 * (`payload.ts`). The URL is its only credential, as for any path-auth
 * webhook: a random name, served at `/webhooks/<name>`.
 *
 * It is served whether or not the installation's inbound hooks are switched on
 * (`gateway/server-http.ts`): a session asks for its own notice, which needs
 * none of the hooks' delivery targets, so the switch that guards those does not
 * guard this.
 */

import { createEndpoint, type WebhookEndpoint } from "../infra/webhook-endpoints.js";

export const SESSION_NOTICE_KIND = "session_notice" as const;

export const RUN_NOTICE_LIMITS = {
  defaultMinutes: 6 * 60,
  maxMinutes: 48 * 60,
  /** Ample for the fields `payload.ts` takes, and nothing more. */
  maxBytes: 4096,
} as const;

export type RunNoticeMint =
  | { ok: true; id: string; url: string; expiresAt: number }
  | { ok: false; error: "no_public_address" | "invalid_params"; message: string };

export type RunNoticeMintDeps = {
  now: () => number;
  publicBaseUrl: () => string | null;
  create: (input: Parameters<typeof createEndpoint>[0]) => WebhookEndpoint;
};

/** The session a `session_notice` endpoint delivers to, or undefined for any other endpoint. */
export function sessionNoticeTarget(endpoint: Pick<WebhookEndpoint, "kind" | "target">): string | undefined {
  if (endpoint.kind !== SESSION_NOTICE_KIND) {
    return undefined;
  }
  const sessionKey = endpoint.target?.sessionKey;
  return typeof sessionKey === "string" && sessionKey.trim() ? sessionKey : undefined;
}

export function mintRunNoticeUrl(
  params: { sessionKey: string; agentId: string; minutes?: number },
  deps: RunNoticeMintDeps,
): RunNoticeMint {
  const minutes = params.minutes ?? RUN_NOTICE_LIMITS.defaultMinutes;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > RUN_NOTICE_LIMITS.maxMinutes) {
    return {
      ok: false,
      error: "invalid_params",
      message: `expires_minutes must be more than 0 and at most ${RUN_NOTICE_LIMITS.maxMinutes}.`,
    };
  }
  const base = deps.publicBaseUrl();
  if (!base) {
    return {
      ok: false,
      error: "no_public_address",
      message:
        "This installation has no public URL (PLAYER_ONE_PUBLIC_URL), so nothing outside it can reach a notice URL. Tell the operator; until then, wait for the run inside your turn.",
    };
  }
  const expiresAt = deps.now() + Math.round(minutes * 60_000);
  const endpoint = deps.create({
    kind: SESSION_NOTICE_KIND,
    target: { sessionKey: params.sessionKey },
    source: "agent",
    owner: params.agentId,
    creator: params.agentId,
    auth: { mode: "path" },
    oneShot: true,
    contentTypes: ["application/json"],
    maxBytes: RUN_NOTICE_LIMITS.maxBytes,
    expiresAt,
  });
  return {
    ok: true,
    id: endpoint.id,
    // The public prefix (`PUBLIC_HOOKS_PREFIX` in gateway/hooks.ts, pinned equal in mint.test.ts): hooks.ts drags the
    // channel plugins in, which a tool's module should not.
    url: `${base.replace(/\/+$/, "")}/webhooks/${encodeURIComponent(endpoint.name)}`,
    expiresAt,
  };
}
