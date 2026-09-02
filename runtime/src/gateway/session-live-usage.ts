import { deriveSessionTotalTokens, normalizeUsage, type UsageLike } from "../agents/usage.js";

const MAX_TRACKED_SESSIONS = 1_000;

type LiveUsageBase = {
  updatedAt?: number | null;
  estimatedCostUsd?: number;
};

type LiveUsageState = {
  storeUpdatedAt: number | null;
  estimatedCostBase?: number;
  estimatedCostDelta: number;
  messageIds: Set<string>;
};

export type LiveSessionUsageSnapshot = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  estimatedCostUsd?: number;
};

function resolveNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resolvePositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readUsageCost(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const cost = (raw as { cost?: unknown }).cost;
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) {
    return undefined;
  }
  return resolveNonNegativeNumber((cost as { total?: unknown }).total);
}

function createState(base: LiveUsageBase): LiveUsageState {
  return {
    storeUpdatedAt: resolveNonNegativeNumber(base.updatedAt) ?? null,
    estimatedCostBase: resolveNonNegativeNumber(base.estimatedCostUsd),
    estimatedCostDelta: 0,
    messageIds: new Set(),
  };
}

export class LiveSessionUsageTracker {
  readonly #sessions = new Map<string, LiveUsageState>();

  observe(params: {
    sessionKey: string;
    messageId: string;
    message: unknown;
    base: LiveUsageBase;
  }): LiveSessionUsageSnapshot | null {
    if (!params.message || typeof params.message !== "object" || Array.isArray(params.message)) {
      return null;
    }
    const message = params.message as Record<string, unknown>;
    if (message.role !== "assistant") {
      return null;
    }
    const usageRaw =
      message.usage && typeof message.usage === "object" && !Array.isArray(message.usage)
        ? message.usage
        : undefined;
    const usage = normalizeUsage(usageRaw as UsageLike | undefined);
    const totalTokens = resolvePositiveNumber(deriveSessionTotalTokens({ usage })); // secret-scan-ok: usage count
    const messageCost = readUsageCost(usageRaw);
    if (!usage && messageCost === undefined) {
      return null;
    }

    const storeUpdatedAt = resolveNonNegativeNumber(params.base.updatedAt) ?? null;
    let state = this.#sessions.get(params.sessionKey);
    if (!state || state.storeUpdatedAt !== storeUpdatedAt) {
      state = createState(params.base);
    }
    if (!state.messageIds.has(params.messageId)) {
      state.messageIds.add(params.messageId);
      if (messageCost !== undefined) {
        state.estimatedCostDelta += messageCost;
      }
    }
    this.#sessions.delete(params.sessionKey);
    this.#sessions.set(params.sessionKey, state);
    while (this.#sessions.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = this.#sessions.keys().next().value as string | undefined;
      if (oldestKey === undefined) {
        break;
      }
      this.#sessions.delete(oldestKey);
    }

    const estimatedCostUsd =
      state.estimatedCostBase !== undefined || state.estimatedCostDelta > 0
        ? (state.estimatedCostBase ?? 0) + state.estimatedCostDelta
        : undefined;
    return {
      inputTokens: resolveNonNegativeNumber(usage?.input), // secret-scan-ok: usage count
      outputTokens: resolveNonNegativeNumber(usage?.output), // secret-scan-ok: usage count
      totalTokens,
      totalTokensFresh: totalTokens === undefined ? undefined : true,
      estimatedCostUsd,
    };
  }

  clear(): void {
    this.#sessions.clear();
  }
}
