/**
 * One compaction episode, derived from the durable entries and nothing else.
 *
 * An episode is the request entry plus, when they exist, the started and
 * terminal entries that join to it by `operationId`. The UI holds no episode
 * state of its own: a reload, a reconnect or a second client rebuilds the exact
 * same phase from the transcript, and a client that loads while a compaction is
 * in flight lands in "compacting" from the request entry alone.
 *
 * Two episodes in a row are two episodes. They never merge and never swap
 * identity, because the key is the request entry's durable id.
 */

export const COMPACTION_OPEN_STATES = ["requested", "running"] as const;

export const COMPACTION_STATUS_STATES = [
  ...COMPACTION_OPEN_STATES,
  "completed",
  "cancelled",
  "failed",
  "skipped",
] as const;

export type CompactionStatusState = (typeof COMPACTION_STATUS_STATES)[number];

/** A request with no outcome IS a compaction in progress. */
export function isOpenCompactionState(state: unknown): state is (typeof COMPACTION_OPEN_STATES)[number] {
  return typeof state === "string" && (COMPACTION_OPEN_STATES as readonly string[]).includes(state);
}

export function isCompactionStatusState(state: unknown): state is CompactionStatusState {
  return typeof state === "string" && (COMPACTION_STATUS_STATES as readonly string[]).includes(state);
}

/**
 * The lifecycle phase of the episode.
 *
 * `requested` and `running` collapse to one phase -- "compacting" -- for every
 * rule that asks "is this episode still open" (the staleness guard, the thinker).
 * The visual bar does distinguish the two (a centred "requested" badge, then the
 * full-width sweep), and reads `state` for that; see `compactionBarState` in
 * `compaction-bar.ts`. The underlying states stay distinct in the transcript.
 */
export type CompactionEpisodePhase = "compacting" | "completed" | "cancelled" | "failed" | "skipped";

export type CompactionRequestSource = "user" | "agent" | "auto";

/** Why the runtime asked, when the request source is "auto": its trigger, idle, or a request that did not fit. */
export type CompactionAutoCause = "trigger" | "idle" | "overflow";

/**
 * The outcome diagnostics the completed lifecycle entry carries: the token
 * reduction the compactor measured and whether its searchable history was
 * persisted. The converter reads them off the entry; nothing here is estimated
 * by the UI.
 */
export type CompactionCompletion = {
  operationId?: string;
  reduction?: {
    sourcePrefixTokens: number;
    replacementTokens: number;
    savingsTokens: number;
  };
  reportStatus?: "persisted" | "reportless";
  reportIndexed?: boolean;
};

export type CompactionEpisode = {
  /** The request entry's durable id. Stable across reloads and across clients. */
  id: string;
  /** The join key every edge of this episode carries. */
  operationId?: string;
  phase: CompactionEpisodePhase;
  state: CompactionStatusState;
  requestSource?: CompactionRequestSource;
  /** With the source "auto": why the runtime asked. Absent on an older compaction, which says only "auto". */
  autoCause?: CompactionAutoCause;
  requestedBy?: string;
  requestedAt?: string;
  reason?: string;
  /** From the completed edge: the real saved-token figure the result shows. */
  completion?: CompactionCompletion;
  /**
   * The compaction boundary entry (pi's `type:"compaction"` summary) this
   * episode produced, when the converter has folded that marker onto the
   * episode. It is the key the durable history report is fetched by and the
   * `data-entry-id` navigation lands on, so the one component owns the result.
   */
  compactionEntryId?: string;
};

export function compactionPhaseForState(state: CompactionStatusState): CompactionEpisodePhase {
  return isOpenCompactionState(state) ? "compacting" : state;
}

export function isCompactionRequestSource(value: unknown): value is CompactionRequestSource {
  return value === "user" || value === "agent" || value === "auto";
}

export function isCompactionAutoCause(value: unknown): value is CompactionAutoCause {
  return value === "trigger" || value === "idle" || value === "overflow";
}

export type CompactionStatusEdge = {
  /** The entry's own durable id. */
  id: string;
  state: CompactionStatusState;
  operationId?: string;
  requestSource?: unknown;
  autoCause?: unknown;
  requestedBy?: unknown;
  requestedAt?: unknown;
  reason?: unknown;
  /** Present on the completed edge only. */
  completion?: CompactionCompletion;
};

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Fold the edges of one episode into the state the component renders.
 *
 * The identity comes from the REQUEST edge and the phase from the LAST, which is
 * what keeps the DOM node alive across `requested -> running -> completed`: the
 * key never moves, only the body does. Callers hand the edges in transcript
 * order, so "last" is the episode's most advanced state.
 */
export function deriveCompactionEpisode(edges: readonly CompactionStatusEdge[]): CompactionEpisode | undefined {
  const first = edges[0];
  const last = edges[edges.length - 1];
  if (!first || !last) return undefined;

  // The request facts live on the request edge; a later edge never carries them
  // and must not blank them.
  const request = edges.find((edge) => isCompactionRequestSource(edge.requestSource));
  // Identity is the REQUEST's, wherever the request sits in the delivered page.
  // Taking it from the array's first element instead made the episode's id --
  // and so the rendered row's React key -- depend on arrival order: a refetch
  // that handed back `running` before `requested` swapped the identity and
  // remounted the card mid-episode.
  const identity = edges.find((edge) => edge.state === "requested") ?? first;
  // The outcome facts live on the completed edge, wherever it sits.
  const completion = edges.find((edge) => edge.state === "completed" && edge.completion)?.completion;

  return {
    id: identity.id,
    ...(asText(identity.operationId) ? { operationId: asText(identity.operationId) } : {}),
    state: last.state,
    phase: compactionPhaseForState(last.state),
    ...(request && isCompactionRequestSource(request.requestSource)
      ? { requestSource: request.requestSource }
      : {}),
    ...(request?.requestSource === "auto" && isCompactionAutoCause(request.autoCause)
      ? { autoCause: request.autoCause }
      : {}),
    ...(asText(request?.requestedBy) ? { requestedBy: asText(request?.requestedBy) } : {}),
    ...(asText(request?.requestedAt) ? { requestedAt: asText(request?.requestedAt) } : {}),
    ...(asText(last.reason) ? { reason: asText(last.reason) } : {}),
    ...(completion ? { completion } : {}),
  };
}

/**
 * Group every status edge in a transcript into its episodes, in the order their
 * requests landed.
 *
 * An edge with no `operationId` is its own episode keyed on its entry id: pi
 * wrote lifecycle entries without one before the join key existed, and merging
 * those into a single phantom episode would put one component over several
 * unrelated compactions.
 */
export function groupCompactionEpisodes(edges: readonly CompactionStatusEdge[]): CompactionEpisode[] {
  const byEpisode = new Map<string, CompactionStatusEdge[]>();
  for (const edge of edges) {
    const key = asText(edge.operationId) ?? `entry:${edge.id}`;
    const bucket = byEpisode.get(key);
    if (bucket) bucket.push(edge);
    else byEpisode.set(key, [edge]);
  }
  const episodes: CompactionEpisode[] = [];
  for (const bucket of byEpisode.values()) {
    const episode = deriveCompactionEpisode(bucket);
    if (episode) episodes.push(episode);
  }
  return episodes;
}
