/**
 * When a session's cache goes cold (account placement, part 6): its last request's start plus how long its route
 * keeps a prompt cached, held back by the margin idle compaction uses (`requestCacheColdAt`). Past it, the session's
 * next request is a full write on any account, so the placer may move it for free. The lifetime is the session's own,
 * from its last request's route, as idle reads it (`gateway/session-compaction-read.ts`): some routes cache for an
 * hour, others for five minutes.
 */

import type { PlayerOneConfig } from "../../../config/config.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { requestCacheColdAt } from "../../compaction-cache-cut.js";
import { resolveExtraParams } from "../extra-params.js";
import { resolvePromptCacheLifetime } from "../prompt-cache-lifetime.js";
import { readStoredSessionLastTurn } from "./session-last-turn-store.js";

/** Epoch ms when the session's last request leaves its cache; undefined when the row holds no last request. */
export function sessionCacheColdAt(params: {
  cfg: PlayerOneConfig | undefined;
  entry: SessionEntry | undefined;
  agentId?: string;
}): number | undefined {
  const stored = readStoredSessionLastTurn(params.entry);
  if (!stored.ok) {
    return undefined;
  }
  const { request } = stored;
  const lifetime = resolvePromptCacheLifetime({
    provider: request.provider,
    modelId: request.model,
    api: request.api ?? "",
    requestParams: resolveExtraParams({
      cfg: params.cfg,
      provider: request.provider,
      modelId: request.model,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    }),
  });
  return requestCacheColdAt(request.startedAt, lifetime);
}
