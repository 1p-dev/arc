import { effectiveTurnUseContext } from "../../agents/turn-use-scope.js";
import type { KindEmbedderResult } from "../../embeddings/kind-embedder.js";
import { embeddingModelKey } from "../../embeddings/model-key.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import type { ChatMeaningDeps } from "./deps.js";

/**
 * The query's vector for meaning search over chats: the natural-language
 * `query` of a `context_search` call, embedded on the bound model inside a
 * short deadline. A call with keywords only never gets here, and anything that
 * stops the embedding (the switch off, the bound model unable to serve, the
 * deadline) leaves the search to keywords alone, as the strand always was.
 */

const log = createSubsystemLogger("chat-meaning");

/** The deadline for one query's embedding: a fraction of the chat strand's own. */
export const QUERY_EMBED_DEADLINE_MS = 1_500;

/** The longest an opened embedder is reused between searches, while no account, provider or list changes. */
const OPENED_REUSE_MS = 30_000;

export type ChatMeaningQuery =
  | { ok: true; model: string; values: number[] }
  | { ok: false; why: "off" | "cannot-serve" | "timeout" | "failed" };

/**
 * The turn's facts the opened embedder was judged by, as part of its reuse key: its switches, and the pool it pays
 * from, so an embedder opened on one pool's account never serves a chat on another (a turn with no pool known reads
 * Default, and is keyed apart from a named one).
 */
function turnUseKey(context: TurnUseContext): string {
  return `outside=${context.outside}:unattended=${context.unattended}:pool=${context.poolId ?? "default"}`;
}

let opened: { key: string; changedAt?: string; stamp?: string; at: number; result: KindEmbedderResult } | null = null;

export async function chatMeaningQueryVector(
  query: string,
  deps: ChatMeaningDeps,
  deadlineMs: number = QUERY_EMBED_DEADLINE_MS,
): Promise<ChatMeaningQuery> {
  const state = deps.store.read();
  if (!state.on || !state.binding || !query.trim()) {
    return { ok: false, why: "off" };
  }
  // The turn is part of what was opened: an embedder opened for one turn's accounts never serves another's, so an
  // account off for other people's use is never reused for an outsider's search (T-1207).
  const key = `${embeddingModelKey(state.binding)}|${turnUseKey(effectiveTurnUseContext(undefined))}`;
  const now = deps.now().getTime();
  // Read before opening, so a switch pressed while it opens is seen by the next search.
  const stamp = deps.accountsStamp();
  try {
    return await withTimeout(
      async () => {
        if (
          !opened ||
          opened.key !== key ||
          opened.changedAt !== state.changedAt ||
          stamp === undefined ||
          opened.stamp !== stamp ||
          now - opened.at > OPENED_REUSE_MS
        ) {
          opened = { key, changedAt: state.changedAt, stamp, at: now, result: await deps.open(state.binding) };
        }
        const result = opened.result;
        if (!result.ok) {
          return { ok: false, why: "cannot-serve" } as const;
        }
        const values = await deps.embedQuery(result.embedder, query);
        return { ok: true, model: result.embedder.modelKey, values } as const;
      },
      { timeoutMs: deadlineMs, label: "chat meaning query" },
    );
  } catch (error) {
    const why = TimeoutError.is(error) ? "timeout" : "failed";
    log.info(`evt=chat_meaning_query_skipped reason=${why} queryLen=${query.length}`);
    return { ok: false, why };
  }
}

/** For tests: forget the opened embedder. */
export function resetChatMeaningQueryCacheForTests(): void {
  opened = null;
}
