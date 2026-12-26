import { type EmbeddingBinding, sameEmbeddingModel } from "../../embeddings/binding.js";
import { embeddingCatalogueProvider } from "../../embeddings/catalogue.js";
import { embeddingModelKey } from "../../embeddings/model-key.js";
import type { EmbeddingModelOff } from "../../embeddings/turned-off.js";
import type { ChatMeaningDeps } from "./deps.js";
import { chatMeaningPace } from "./pace.js";
import { indexModelOff } from "./paused.js";
import { chatMeaningProblem, noteChatMeaningProblem } from "./problem.js";
import type { ChatMeaningState } from "./state.js";

/**
 * The operator's side of "Search chats by meaning": what its page shows (the
 * switch, the model, the back-fill's progress and pace), the switch, and the
 * rebuild onto another model
 * (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md).
 *
 * The vectors are bound to the model that made them. Switching on binds them
 * to the first routable embedding model that can serve; reordering the list,
 * a provider switched off, the model turned off for Memory search or ignored (which pauses
 * them) or an embedding error never moves them. When the
 * first model differs from the bound one, the page offers "Rebuild on <model>…",
 * which asks first (operator decision, 2026-11-15: the ask is beside the switch),
 * because it re-embeds every unit on the operator's account. The rebuild
 * replaces the vectors in place, newest chats first, and meaning search finds
 * only what is re-embedded until it finishes.
 */

/** A model as the page names it: the provider as the Accounts page spells it, the model id and the vectors' key. */
export type ChatMeaningModel = { provider: string; model: string; key: string };

export type ChatMeaningStatus = {
  on: boolean;
  /** The model the vectors are bound to; null until the switch was first turned on. */
  bound: ChatMeaningModel | null;
  /** The first routable embedding model that can serve now: what switching on binds to, and a rebuild moves to. */
  first: ChatMeaningModel | null;
  /** The first model, when the vectors are bound to another: the page offers to rebuild on it. */
  rebuildTo: ChatMeaningModel | null;
  /** Whether the model in use (the bound one, else the first) can embed now. */
  serving: boolean;
  /** Why it cannot, in the seam's words. */
  reason?: string;
  /** The operator turned the bound model off for Memory search, ignored it, or both: paused, with its vectors kept. */
  modelOff?: EmbeddingModelOff;
  /** Who bills the embeddings, in the words every surface shows ("API", "Subscription", "Included"). */
  account?: string;
  /** Chat units (titles and summaries) on the bound model, and how many hold a vector; absent without an indexer. */
  units?: number;
  embedded?: number;
  /** The last back-fill failure, while it stands. */
  problem?: string;
  /**
   * While it is on and working: the back-fill's measured pace on the bound model, in units a minute, from its last
   * few minutes of rounds that had more to do; absent until it has measured one, and while it cannot serve or a
   * failure stands (pace.ts). The page works the time left out of it.
   */
  ratePerMinute?: number;
  /**
   * When vectors were last stored on the bound model, ISO: this gateway's own record while it has one, else the
   * indexer's newest `embedded_at` for the model, so a restart does not forget it. Absent when neither knows.
   */
  lastEmbeddedAt?: string;
};

export type ChatMeaningAnswer = { ok: true; status: ChatMeaningStatus } | { ok: false; error: string };

function modelOf(binding: EmbeddingBinding): ChatMeaningModel {
  return {
    provider: embeddingCatalogueProvider(binding.provider),
    model: binding.model,
    key: embeddingModelKey(binding),
  };
}

export async function chatMeaningStatus(deps: ChatMeaningDeps): Promise<ChatMeaningStatus> {
  const state = deps.store.read();
  const first = await deps.open(null);
  const bound = state.binding ? await deps.open(state.binding) : null;
  const inUse = bound ?? first;
  const modelOff = bound ? indexModelOff(bound) : undefined;
  const firstModel = first.ok ? modelOf(first.embedder.binding) : null;
  const boundModel = state.binding ? modelOf(state.binding) : null;
  const counts = boundModel ? await deps.vectors.status(boundModel.key).catch(() => null) : null;
  const differs = Boolean(state.binding && first.ok && !sameEmbeddingModel(state.binding, first.embedder.binding));
  const pace = boundModel ? chatMeaningPace(boundModel.key, deps.now().getTime()) : {};
  const problem = chatMeaningProblem();
  const lastEmbeddedAt =
    pace.lastEmbeddedAt !== undefined ? new Date(pace.lastEmbeddedAt).toISOString() : counts?.lastEmbeddedAt;
  return {
    on: state.on,
    bound: boundModel,
    first: firstModel,
    rebuildTo: differs ? firstModel : null,
    serving: inUse.ok,
    ...(inUse.ok ? {} : { reason: inUse.reason }),
    ...(modelOff ? { modelOff } : {}),
    ...(inUse.ok && inUse.embedder.account ? { account: inUse.embedder.account } : {}),
    ...(counts ? { units: counts.units, embedded: counts.embedded } : {}),
    ...(state.on && problem ? { problem } : {}),
    ...(state.on && inUse.ok && !problem && pace.perMinute !== undefined
      ? { ratePerMinute: Math.round(pace.perMinute * 10) / 10 }
      : {}),
    ...(lastEmbeddedAt !== undefined ? { lastEmbeddedAt } : {}),
  };
}

function write(deps: ChatMeaningDeps, next: Omit<ChatMeaningState, "changedAt">): void {
  deps.store.write({ ...next, changedAt: deps.now().toISOString() });
}

/**
 * The switch. On binds the vectors to the first routable model that can serve,
 * unless they are bound already (switching off keeps the binding, so switching
 * on again carries on with it). With nothing that can serve and nothing bound,
 * the switch stays off and the answer says why.
 */
export function setChatMeaning(on: boolean, deps: ChatMeaningDeps): Promise<ChatMeaningAnswer> {
  return serialised(async () => {
    if (!on) {
      write(deps, { on: false, binding: deps.store.read().binding });
      noteChatMeaningProblem(undefined);
      return { ok: true, status: await chatMeaningStatus(deps) };
    }
    let binding = deps.store.read().binding;
    if (!binding) {
      const first = await deps.open(null);
      if (!first.ok) {
        return { ok: false, error: first.reason };
      }
      binding = await deps.preferShort(first.embedder.binding);
    }
    write(deps, { on: true, binding });
    return { ok: true, status: await chatMeaningStatus(deps) };
  });
}

/**
 * The confirmed rebuild onto the first routable model. `to` is the key the page
 * showed, so a confirmation never moves the vectors to a model the operator did
 * not see: when the first model has changed since, nothing moves and the answer
 * says so.
 */
export function rebuildChatMeaning(to: string, deps: ChatMeaningDeps): Promise<ChatMeaningAnswer> {
  return serialised(async () => {
    const first = await deps.open(null);
    if (!first.ok) {
      return { ok: false, error: first.reason };
    }
    if (embeddingModelKey(first.embedder.binding) !== to) {
      return {
        ok: false,
        error: `The first embedding model is now ${first.embedder.binding.model}, not the one you confirmed. Nothing was rebuilt; look again and confirm.`,
      };
    }
    const binding = await deps.preferShort(first.embedder.binding);
    // Read last, so the switch stays where it is now, whatever happened while the model was opened.
    const state = deps.store.read();
    if (state.binding && sameEmbeddingModel(state.binding, first.embedder.binding)) {
      return { ok: true, status: await chatMeaningStatus(deps) };
    }
    write(deps, { on: state.on, binding });
    noteChatMeaningProblem(undefined);
    return { ok: true, status: await chatMeaningStatus(deps) };
  });
}

/** The switch and the rebuild, one at a time: each reads the state it writes over, so two never interleave. */
let queue: Promise<unknown> = Promise.resolve();

function serialised<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}
