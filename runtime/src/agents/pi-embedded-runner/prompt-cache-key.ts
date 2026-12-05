import { createHash } from "node:crypto";
import os from "node:os";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { resolveStateDir } from "../../config/paths.js";
import { readDeviceIdentityId } from "../../infra/device-identity.js";
import { streamSimple } from "../pi-api-registry.js";
import { streamWithPayloadPatch, withStreamAgentId } from "./stream-payload-utils.js";

/**
 * The provider prompt cache key: one per instance, agent, provider and model,
 * never one per chat (#849).
 *
 * OpenAI partitions its prompt cache by `prompt_cache_key` ("separates cache
 * reuse between groups of requests"), so a key per chat made every new chat of
 * an agent start cold, although two chats of one agent send a byte-identical
 * prefix up to their first conversation item (pinned in
 * prompt-cache-prefix.test.ts). OpenAI's guidance: reuse one key for related
 * requests, and give a session its own key only when it needs its own cache
 * accounting.
 *
 * - Instance scope: tenants that share one provider organization must not share
 *   a key (cache-hit probing across users, and one key's request volume). The
 *   scope is the gateway's persisted device id, so a restart keeps the key and
 *   the warm cache; hostname plus state dir stands in when there is no identity.
 * - No account: providers already isolate caches per organization, account or
 *   workspace. Adding the auth profile would only split one agent's cache when
 *   failover rotates profiles within one organization.
 * - No sharding: OpenAI suggests about 15 requests a minute per key before
 *   overflow routing, which costs hits on the overflow share, not errors.
 *   Sharding by chat would bring the cold starts back.
 * - Hashed, so agent ids never reach the provider: 48 characters, inside
 *   OpenAI's 64.
 *
 * `options.sessionId` itself stays per chat: pi-ai keys the Codex WebSocket
 * connection, its `previous_response_id` continuation and the Responses
 * affinity headers on it, and concurrent chats must not share those.
 */

const KEY_PREFIX = "player-one-";

let scopeMemo: string | undefined;

/**
 * The instance this key belongs to, read once per process: the wrapper sits on
 * the turn path, and a synchronous file read per request is not acceptable
 * there. The gateway writes its device identity at boot, before any turn, so
 * the fallback only lasts until a restart on an instance whose identity file
 * is missing or unreadable.
 */
export function resolvePromptCacheScope(): string {
  if (scopeMemo === undefined) {
    const deviceId = readDeviceIdentityId();
    scopeMemo = deviceId ? `device:${deviceId}` : `host:${os.hostname()}:${resolveStateDir()}`;
  }
  return scopeMemo;
}

/** The key every chat of this agent sends to this provider and model. */
export function agentPromptCacheKey(params: {
  agentId: string;
  provider: string;
  modelId: string;
  scope?: string;
}): string {
  const digest = createHash("sha256")
    .update([params.scope ?? resolvePromptCacheScope(), params.agentId, params.provider, params.modelId].join("\0"))
    .digest("base64url");
  return `${KEY_PREFIX}${digest}`;
}

/** Stream options as the runtime's wrappers see them: pi-ai's, plus the agent's cache key. */
type PromptCacheKeyStreamOptions = { promptCacheKey?: unknown; sessionId?: unknown };

/**
 * The key a provider's cache routing hint should carry: the agent's key when
 * the run installed one, else the chat's session id (a caller outside the agent
 * runner). For hints set by the runtime's own wrappers (xAI's conversation
 * header, OpenRouter's sticky-routing `session_id`).
 */
export function promptCacheRoutingKey(options: unknown): string | undefined {
  const { promptCacheKey, sessionId } = (options ?? {}) as PromptCacheKeyStreamOptions;
  const key = typeof promptCacheKey === "string" ? promptCacheKey : typeof sessionId === "string" ? sessionId : "";
  return key.trim() || undefined;
}

/**
 * Give every request of an agent's run the agent's cache key. Installed
 * outermost by applyExtraParamsToAgent, so the inner wrappers see
 * `options.promptCacheKey` and this patch runs after theirs.
 *
 * `prompt_cache_key` is rewritten only where the adapter set one: retention
 * "none" and the strip for endpoints that are not OpenAI's own leave none, and
 * that stays so. Covers every adapter that sets it from the session id: Codex
 * (SSE and WebSocket), Responses over HTTP, Azure Responses, Chat Completions
 * and the runtime's own Responses WebSocket stream.
 */
export function createAgentPromptCacheKeyWrapper(
  baseStreamFn: StreamFn | undefined,
  agentId: string | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  const agent = agentId?.trim();
  if (!agent) {
    return underlying;
  }
  return (model, context, options) => {
    const promptCacheKey = agentPromptCacheKey({
      agentId: agent,
      provider: typeof model.provider === "string" ? model.provider : "",
      modelId: typeof model.id === "string" ? model.id : "",
    });
    return streamWithPayloadPatch(
      underlying,
      model,
      context,
      withStreamAgentId({ ...options, promptCacheKey }, agent) as Parameters<StreamFn>[2],
      (payload) => {
        if (typeof payload.prompt_cache_key === "string") {
          payload.prompt_cache_key = promptCacheKey;
        }
      },
    );
  };
}

export const __testing = {
  /** A new process, as far as the scope is concerned. */
  resetPromptCacheScopeForTest(): void {
    scopeMemo = undefined;
  },
};
