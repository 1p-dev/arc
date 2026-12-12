// Agent/operator-created inbound webhooks (Plan 04, slice 2.3).
//
// `webhook.create` mints a persistent registry endpoint that the runtime /hooks
// route serves (resolved by name, authenticated by the endpoint's OWN auth --
// see webhook-auth.ts + the /hooks registry fall-through). This is the "any
// agent can make a webhook" half of the plan; it is gateway-native (not a plugin
// verb) because the abuse guard needs cfg + resolveDeliveryTarget, which are
// gateway-internal.
//
// ABUSE GUARD (operator-agreed policy): an agent-created endpoint must NOT be
// able to deliver to an arbitrary recipient. The delivery target must resolve
// against CONFIGURED channels + per-channel allowlists -- enforced by reusing
// resolveDeliveryTarget (the exact resolver the dispatch path uses), so there is
// no second, weaker code path. agent_turn additionally honours
// hooks.allowedAgents via isHookAgentAllowed. Capability-gated on
// PLAYER_ONE_PUBLIC_URL and on hooks being enabled; fails closed otherwise.

import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveDeliveryTarget } from "../cron/isolated-agent/delivery-target.js";
import { getPublicBaseUrl } from "../flowdown/runtime/capabilities.js";
import {
  createEndpoint,
  type WebhookAuth,
  type WebhookEndpoint,
  WebhookEndpointNameInUseError,
} from "../infra/webhook-endpoints.js";
import { DEFAULT_PROJECT_ID, getSessionProjectId, listProjectsForEntity } from "../projects/store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { isHookAgentAllowed, PUBLIC_HOOKS_PREFIX, resolveHooksConfig, resolveHookTargetAgentId } from "./hooks.js";

export type WebhookCreateKind = "notify" | "agent_turn";

export type WebhookCreateInput = {
  name?: string;
  kind: WebhookCreateKind;
  target: Record<string, unknown>;
  auth?: WebhookAuth;
  creator?: string;
  expiresMs?: number;
  ipAllowlist?: string[];
  contentTypes?: string[];
  maxBytes?: number;
};

export type WebhookCreateResult =
  | {
      ok: true;
      id: string;
      name: string;
      url: string;
      kind: WebhookCreateKind;
      expiresAt: number | null;
      auth: WebhookAuth;
      /** Present when the URL is the endpoint's only credential: always, for path auth. */
      warning?: string;
    }
  | { ok: false; error: string; reason: string };

/**
 * What the creator is told when the URL itself is the only thing between the
 * internet and this endpoint. A chosen name is readable, so it is guessable as
 * well; a minted one is not, but it still works for anyone it reaches.
 */
export function webhookUnsignedWarning(name: string, chosen: boolean): string {
  const base =
    "This webhook has no signing secret: anyone who has its URL can trigger it, so give the URL only to the service that calls it.";
  return chosen
    ? `${base} Its name "${name}" was chosen, so the URL can also be guessed; omit the name for an unguessable one, or use a persistent Flowdown webhook with a signing secret for a provider that signs its calls.`
    : base;
}

export type WebhookCreateDeps = {
  cfg: PlayerOneConfig;
  /** The creating agent (delivery resolution + provenance). Defaults to the runtime default agent. */
  agentId?: string;
  /** Optional creating chat session key so `agent_turn` endpoints created inside a Project inherit it when valid. */
  sessionKey?: string;
  now?: number;
  resolveTarget?: typeof resolveDeliveryTarget;
  create?: typeof createEndpoint;
  publicBaseUrl?: () => string | null;
  /** Whether the `/webhooks/` ingress already serves a name (a flow trigger, a consumer, a one-shot wait). */
  ingressServesName?: (name: string) => Promise<boolean>;
  /** Test seam for Project membership lookup. */
  listAgentProjects?: (agentId: string) => Array<{ id: string }>;
  /** Test seam for reading the creating session's Project. */
  getSessionProjectId?: typeof getSessionProjectId;
};

/**
 * The ingress's own answer, imported when a NAMED endpoint is created: the
 * module carries the Flowdown runtime and the vault, which nothing else here
 * needs.
 */
async function defaultIngressServesName(name: string): Promise<boolean> {
  const { webhookIngressServesName } = await import("./player-one-registrations/webhooks/webhookIngress.js");
  return await webhookIngressServesName(name);
}

const AGENT_CREATABLE_KINDS = new Set<WebhookCreateKind>(["notify", "agent_turn"]);

/** RFC 3986 unreserved characters: safe in a path segment with no encoding. */
const WEBHOOK_NAME_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * Externally-reachable base URL, or null if unset (capability gate).
 *
 * ONE READER. The webhook capability check (`flowdown/runtime/capabilities.ts`)
 * owns how the webhook system learns its public address; this name stays for
 * the callers that already import it, and asks that owner rather than reading
 * the variable a second time.
 */
export function webhookPublicBaseUrl(): string | null {
  return getPublicBaseUrl();
}

export async function createWebhookEndpoint(
  input: WebhookCreateInput,
  deps: WebhookCreateDeps,
): Promise<WebhookCreateResult> {
  const baseUrl = (deps.publicBaseUrl ?? webhookPublicBaseUrl)();
  if (!baseUrl) {
    return {
      ok: false,
      error: "feature_unavailable",
      reason:
        "PLAYER_ONE_PUBLIC_URL is not configured on this gateway; set it to the externally-reachable base URL to enable inbound webhooks.",
    };
  }

  const cfg = deps.cfg;
  // resolveHooksConfig returns null when hooks are disabled and THROWS when they
  // are enabled but misconfigured (e.g. no token). Either way the endpoint could
  // not be served, so treat both as "unavailable" rather than 500.
  let hooksConfig: ReturnType<typeof resolveHooksConfig> = null;
  try {
    hooksConfig = resolveHooksConfig(cfg);
  } catch (err) {
    return {
      ok: false,
      error: "feature_unavailable",
      reason: `inbound hooks are misconfigured: ${(err as Error).message}`,
    };
  }
  if (!hooksConfig) {
    return {
      ok: false,
      error: "feature_unavailable",
      // Name the route, not just the setting: an owner agent can turn this on
      // itself, and the previous wording ("set hooks.enabled=true") read as
      // something only an operator could do (ticket 2408).
      reason:
        "inbound hooks are disabled on this gateway. An owner agent can switch them " +
        "on: load the config-safety skills, then gateway config.patch the `hooks` path " +
        "with enabled true and a token (collect the token with a secret field in a form " +
        "card and patch the returned vault reference, never a literal). This restarts the " +
        "gateway.",
    };
  }

  if (!AGENT_CREATABLE_KINDS.has(input.kind)) {
    return {
      ok: false,
      error: "invalid_kind",
      reason: `webhook.create supports notify and agent_turn, not "${input.kind}"`,
    };
  }

  // A name is a URL path segment and, for path auth, the secret itself. Anything
  // needing percent-encoding used to be stored happily and then never resolve,
  // handing the caller a URL that always 404'd (#405). Refuse it at the point of
  // asking rather than minting something uncallable. Deliberately not enforced in
  // the registry layer: config-declared `hooks.mappings` write rows there too, and
  // rejecting those would drop an operator's mapping off the Webhooks page while
  // the mapping itself kept working.
  const requestedName = typeof input.name === "string" ? input.name.trim() : "";
  if (requestedName && !WEBHOOK_NAME_PATTERN.test(requestedName)) {
    return {
      ok: false,
      error: "invalid_name",
      reason:
        `webhook name "${requestedName}" is not URL-safe. Use letters, digits, dot, dash, ` +
        `underscore or tilde (1-128 characters), or omit the name for an unguessable one.`,
    };
  }

  const auth = input.auth ?? { mode: "path" as const };
  if (auth.mode !== "path" || auth.secretRef) {
    return {
      ok: false,
      error: "invalid_auth",
      reason: "agent-created endpoints support path auth only; use a persistent Flowdown webhook for vault-backed HMAC",
    };
  }

  const agentId = deps.agentId?.trim() || resolveDefaultAgentId(cfg);
  const resolveTarget = deps.resolveTarget ?? resolveDeliveryTarget;
  const target = input.target ?? {};
  const storedTarget: Record<string, unknown> = { ...target };
  const channel = typeof target.channel === "string" ? target.channel : undefined;
  const to = typeof target.to === "string" ? target.to : undefined;
  const accountId = typeof target.accountId === "string" ? target.accountId : undefined;

  if (input.kind === "agent_turn") {
    const rawTargetAgentId = typeof target.agentId === "string" ? target.agentId : undefined;
    if (!isHookAgentAllowed(hooksConfig, rawTargetAgentId)) {
      return {
        ok: false,
        error: "agent_not_allowed",
        reason: `target agent "${String(rawTargetAgentId)}" is not permitted by hooks.allowedAgents`,
      };
    }
    const effectiveTargetAgentId = normalizeAgentId(
      resolveHookTargetAgentId(hooksConfig, rawTargetAgentId) ?? resolveDefaultAgentId(cfg),
    );
    const hasExplicitProjectId =
      Object.prototype.hasOwnProperty.call(target, "projectId") && target.projectId !== undefined;
    if (hasExplicitProjectId) {
      const requestedProjectId = typeof target.projectId === "string" ? target.projectId.trim() : "";
      if (!requestedProjectId) {
        return {
          ok: false,
          error: "invalid_project",
          reason: "target.projectId must be a non-empty Project ID string",
        };
      }
      const listAgentProjects = deps.listAgentProjects ?? ((id: string) => listProjectsForEntity("agent", id));
      const targetMember = listAgentProjects(effectiveTargetAgentId).some((p) => p.id === requestedProjectId);
      if (!targetMember) {
        return {
          ok: false,
          error: "project_not_allowed",
          reason: `target agent "${effectiveTargetAgentId}" is not a member of Project "${requestedProjectId}"`,
        };
      }
      const creatingAgentId = deps.agentId?.trim() ? normalizeAgentId(deps.agentId) : undefined;
      if (creatingAgentId && creatingAgentId !== effectiveTargetAgentId) {
        const creatorMember = listAgentProjects(creatingAgentId).some((p) => p.id === requestedProjectId);
        if (!creatorMember) {
          return {
            ok: false,
            error: "project_not_allowed",
            reason: `creating agent "${creatingAgentId}" is not a member of Project "${requestedProjectId}"`,
          };
        }
      }
      storedTarget.projectId = requestedProjectId;
    } else if (deps.sessionKey?.trim()) {
      // No explicit target.projectId: inherit the creating chat's Project when
      // non-default and permitted for both target and creating agents, so a
      // multi-project agent's webhook created inside a Project lands there
      // (T-f1a4b0e66833 / T-1211). Best-effort: dispatch-time single-project
      // resolution still applies when unset.
      try {
        const callerProjectId = (deps.getSessionProjectId ?? getSessionProjectId)(deps.sessionKey.trim());
        if (callerProjectId && callerProjectId !== DEFAULT_PROJECT_ID) {
          const listAgentProjects = deps.listAgentProjects ?? ((id: string) => listProjectsForEntity("agent", id));
          const creatingAgentId = deps.agentId?.trim() ? normalizeAgentId(deps.agentId) : undefined;
          const targetMember = listAgentProjects(effectiveTargetAgentId).some((p) => p.id === callerProjectId);
          const creatorMember =
            !creatingAgentId ||
            creatingAgentId === effectiveTargetAgentId ||
            listAgentProjects(creatingAgentId).some((p) => p.id === callerProjectId);
          if (targetMember && creatorMember) {
            storedTarget.projectId = callerProjectId;
          }
        }
      } catch {
        // Best-effort inheritance; dispatch-time single-project resolution still applies.
      }
    }
  }

  // Abuse guard: validate the delivery target against configured channels +
  // allowlists. notify always delivers; agent_turn only when it asks to deliver.
  const wantsDelivery = input.kind === "notify" || (target.deliver !== false && Boolean(channel));
  if (wantsDelivery) {
    const resolved = await resolveTarget(cfg, agentId, {
      channel: channel as never,
      to,
      accountId,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        error: "target_not_allowed",
        reason: `delivery target is not a configured/allowed channel or recipient: ${resolved.error.message}`,
      };
    }
  }

  // THE SHARED PREFIX. This endpoint is served on `/webhooks/<name>`, where the
  // runtime answers first for a name it owns, so a name the Flowdown ingress
  // already serves would be taken from it: a flow's trigger, a phone line's
  // callback, an open wait, all silently rerouted to this endpoint. A minted
  // name cannot collide; a chosen one is refused like a duplicate.
  if (input.name && (await (deps.ingressServesName ?? defaultIngressServesName)(input.name))) {
    return {
      ok: false,
      error: "name_in_use",
      reason: `webhook name already in use by a Flowdown webhook on the same address: ${input.name}`,
    };
  }

  const now = deps.now ?? Date.now();
  try {
    const ep: WebhookEndpoint = (deps.create ?? createEndpoint)({
      name: input.name,
      kind: input.kind,
      target: storedTarget,
      source: "agent",
      creator: input.creator ?? agentId,
      auth,
      expiresAt: typeof input.expiresMs === "number" && input.expiresMs > 0 ? now + input.expiresMs : null,
      ipAllowlist: Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null,
      contentTypes: input.contentTypes,
      maxBytes: input.maxBytes,
    });
    return {
      ok: true,
      id: ep.id,
      name: ep.name,
      // Hand out the public prefix, not hooks.basePath: it is what tenant ingress
      // routes to the runtime and what webhook.list shows, so the URL an agent
      // gives out matches the one the operator sees on the Webhooks page.
      url: `${baseUrl}${PUBLIC_HOOKS_PREFIX}/${encodeURIComponent(ep.name)}`,
      kind: ep.kind as WebhookCreateKind,
      expiresAt: ep.expiresAt,
      auth: ep.auth,
      // Agent-created endpoints are path auth only (refused otherwise above).
      ...(ep.auth.mode === "path" && !ep.auth.secretRef
        ? { warning: webhookUnsignedWarning(ep.name, Boolean(requestedName)) }
        : {}),
    };
  } catch (err) {
    if (err instanceof WebhookEndpointNameInUseError) {
      return { ok: false, error: "name_in_use", reason: `webhook name already in use: ${err.endpointName}` };
    }
    throw err;
  }
}
