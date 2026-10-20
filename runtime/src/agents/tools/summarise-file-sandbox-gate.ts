/**
 * How many of summarise_file's sandbox conversions run at once, and the
 * Markdown each one leaves for the call that follows it.
 *
 * Each conversion may hold up to a gigabyte for up to five minutes, and the
 * jail shares the gateway's host or pod, so a stranger who opens several chats
 * on a public agent must not be able to run several at once (A5 review, S2).
 * One conversion runs at a time per agent and two across the instance. A call
 * waits its turn, but not for ever and not in a long line: past
 * `maxQueuedPerAgent` waiting calls, or after `maxWaitMs`, it is refused as
 * busy, and a call whose run is aborted leaves the line at once (round 2, R2),
 * so one stranger's slow documents cannot hold another visitor's chat.
 *
 * A normal summary is two calls on one file, the probe that counts chunks and
 * the call that summarises them, so the Markdown is kept for a few minutes
 * under a key that names the agent, the file's path in the sandbox, its size
 * and its modification time, and the second call does not convert again.
 */

import { SANDBOX_CONVERSION_ABORTED } from "./summarise-file-sandbox-conversion.js";

export const SANDBOX_CONVERSIONS_AT_ONCE = 2;
const MAX_QUEUED_PER_AGENT = 3;
const MAX_WAIT_MS = 60_000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;

export const SANDBOX_CONVERSION_BUSY =
  "document_extraction_busy: this agent is already converting other documents; try again in a minute";

type CachedMarkdown = { markdown: Buffer; expiresAt: number };

export type SandboxConversionGate = {
  /**
   * The Markdown for `cacheKey`, converted by `convert` unless a recent call
   * left it, with at most one conversion at a time for `agentKey`.
   */
  convert(params: {
    agentKey: string;
    cacheKey: string;
    convert: () => Promise<Buffer>;
    signal?: AbortSignal;
  }): Promise<Buffer>;
};

/** A counting semaphore whose waiters leave on abort or after a deadline. */
class Slots {
  private running = 0;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly size: number) {}

  get waiting(): number {
    return this.waiters.size;
  }

  get idle(): boolean {
    return this.running === 0 && this.waiters.size === 0;
  }

  async acquire(params: { signal?: AbortSignal; deadline: number; now: () => number }): Promise<() => void> {
    if (params.signal?.aborted) {
      throw new Error(SANDBOX_CONVERSION_ABORTED);
    }
    if (this.running < this.size) {
      this.running += 1;
      return this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const settle = () => {
        this.waiters.delete(wake);
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        settle();
        reject(new Error(SANDBOX_CONVERSION_ABORTED));
      };
      const wake = () => {
        settle();
        resolve();
      };
      const timer = setTimeout(
        () => {
          settle();
          reject(new Error(SANDBOX_CONVERSION_BUSY));
        },
        Math.max(0, params.deadline - params.now()),
      );
      params.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(wake);
    });
    // Woken by a release that handed its slot over: already counted.
    return this.release();
  }

  /** Gives the slot to the longest waiter, or frees it; never both, so no newcomer slips in between. */
  private release(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.values().next();
      if (next.done) {
        this.running -= 1;
      } else {
        next.value();
      }
    };
  }
}

export function createSandboxConversionGate(
  options: { atOnce?: number; maxQueuedPerAgent?: number; maxWaitMs?: number; now?: () => number } = {},
): SandboxConversionGate {
  const now = options.now ?? Date.now;
  const maxQueued = options.maxQueuedPerAgent ?? MAX_QUEUED_PER_AGENT;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const instance = new Slots(options.atOnce ?? SANDBOX_CONVERSIONS_AT_ONCE);
  const perAgent = new Map<string, Slots>();
  const cache = new Map<string, CachedMarkdown>();

  const cached = (key: string): Buffer | undefined => {
    const entry = cache.get(key);
    if (entry && entry.expiresAt > now()) {
      return entry.markdown;
    }
    cache.delete(key);
    return undefined;
  };

  const remember = (key: string, markdown: Buffer) => {
    for (const [entryKey, entry] of cache) {
      if (entry.expiresAt <= now()) {
        cache.delete(entryKey);
      }
    }
    if (markdown.length > CACHE_MAX_BYTES) {
      return;
    }
    cache.set(key, { markdown, expiresAt: now() + CACHE_TTL_MS });
    let total = 0;
    for (const entry of cache.values()) {
      total += entry.markdown.length;
    }
    // Oldest first, in insertion order.
    for (const [entryKey, entry] of cache) {
      if (total <= CACHE_MAX_BYTES) {
        break;
      }
      cache.delete(entryKey);
      total -= entry.markdown.length;
    }
  };

  return {
    async convert({ agentKey, cacheKey, convert, signal }) {
      const hit = cached(cacheKey);
      if (hit) {
        return hit;
      }
      const agentSlots = perAgent.get(agentKey) ?? new Slots(1);
      perAgent.set(agentKey, agentSlots);
      if (agentSlots.waiting >= maxQueued) {
        throw new Error(SANDBOX_CONVERSION_BUSY);
      }
      const deadline = now() + maxWaitMs;
      try {
        const releaseAgent = await agentSlots.acquire({ signal, deadline, now });
        try {
          // A call queued behind the same file finds the Markdown its twin left.
          const queuedHit = cached(cacheKey);
          if (queuedHit) {
            return queuedHit;
          }
          const releaseInstance = await instance.acquire({ signal, deadline, now });
          try {
            const markdown = await convert();
            remember(cacheKey, markdown);
            return markdown;
          } finally {
            releaseInstance();
          }
        } finally {
          releaseAgent();
        }
      } finally {
        if (agentSlots.idle && perAgent.get(agentKey) === agentSlots) {
          perAgent.delete(agentKey);
        }
      }
    },
  };
}

/** The instance's one gate. */
export const sandboxConversionGate = createSandboxConversionGate();
