export const INBOUND_TURN_SOURCES = ["user", "teammate"] as const;

export type InboundTurnSource = (typeof INBOUND_TURN_SOURCES)[number];

export type InboundTurnCadenceEvent<TContext> = {
  source: InboundTurnSource;
  sessionKey: string;
  context: TContext;
  nowMs?: number;
};

export type InboundTurnCadenceState = {
  matchingTurnCount: number;
  lastMatchedAt: number;
  lastTriggeredAt?: number;
};

export type InboundTurnCadenceAlgorithm<TContext> = (params: {
  event: InboundTurnCadenceEvent<TContext>;
  state: Readonly<InboundTurnCadenceState>;
}) => boolean;

export type InboundTurnCadencePolicy<TContext> = {
  id: string;
  sources: readonly InboundTurnSource[];
  scopeKey: (event: InboundTurnCadenceEvent<TContext>) => string;
  shouldTrigger: InboundTurnCadenceAlgorithm<TContext>;
};

const DEFAULT_STATE_LIMIT = 4096;

/**
 * Bounded, process-local cadence state for hidden inbound-turn context.
 * Callers choose the durable decision boundary when retry stability matters.
 */
export class InboundTurnCadenceTracker {
  readonly #states = new Map<string, InboundTurnCadenceState>();
  readonly #stateLimit: number;

  constructor(stateLimit = DEFAULT_STATE_LIMIT) {
    if (!Number.isSafeInteger(stateLimit) || stateLimit < 1) {
      throw new RangeError("Inbound turn cadence state limit must be a positive integer.");
    }
    this.#stateLimit = stateLimit;
  }

  evaluate<TContext>(
    policy: InboundTurnCadencePolicy<TContext>,
    event: InboundTurnCadenceEvent<TContext>,
  ): boolean {
    if (!policy.sources.includes(event.source)) {
      return false;
    }
    const scopeKey = policy.scopeKey(event).trim();
    if (!policy.id.trim() || !scopeKey) {
      throw new Error("Inbound turn cadence policies require non-empty policy and scope keys.");
    }

    const key = `${policy.id}\0${scopeKey}`;
    const previous = this.#states.get(key);
    const nowMs = event.nowMs ?? Date.now();
    const state: InboundTurnCadenceState = {
      matchingTurnCount: (previous?.matchingTurnCount ?? 0) + 1,
      lastMatchedAt: nowMs,
      ...(previous?.lastTriggeredAt !== undefined
        ? { lastTriggeredAt: previous.lastTriggeredAt }
        : {}),
    };
    const triggered = policy.shouldTrigger({ event, state });
    if (triggered) {
      state.lastTriggeredAt = nowMs;
    }

    // Refresh insertion order so the bound behaves as a simple LRU.
    this.#states.delete(key);
    this.#states.set(key, state);
    if (this.#states.size > this.#stateLimit) {
      const oldest = this.#states.keys().next().value;
      if (oldest !== undefined) {
        this.#states.delete(oldest);
      }
    }
    return triggered;
  }

  reset(): void {
    this.#states.clear();
  }
}

export function firstAndEveryMatchingTurn<TContext>(
  interval: number,
): InboundTurnCadenceAlgorithm<TContext> {
  if (!Number.isSafeInteger(interval) || interval < 1) {
    throw new RangeError("Inbound turn cadence interval must be a positive integer.");
  }
  return ({ state }) => state.matchingTurnCount === 1 || state.matchingTurnCount % interval === 0;
}
