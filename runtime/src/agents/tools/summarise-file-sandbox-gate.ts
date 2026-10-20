/**
 * How many of summarise_file's sandbox conversions run at once, and the
 * Markdown each one leaves for the call that follows it.
 *
 * Each conversion may hold up to a gigabyte for up to five minutes, and the
 * jail shares the gateway's host or pod, so a stranger who opens several chats
 * on a public agent must not be able to run several at once (A5 review, S2).
 * One conversion runs at a time per agent and two across the instance; the
 * rest wait their turn. A normal summary is two calls on one file, the probe
 * that counts chunks and the call that summarises them, so the Markdown is
 * kept for a few minutes under a key that names the agent, the file's path in
 * the sandbox, its size and its modification time, and the second call does
 * not convert again.
 */

import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";

export const SANDBOX_CONVERSIONS_AT_ONCE = 2;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;

type CachedMarkdown = { markdown: Buffer; expiresAt: number };

export type SandboxConversionGate = {
  /**
   * The Markdown for `cacheKey`, converted by `convert` unless a recent call
   * left it, with at most one conversion at a time for `agentKey`.
   */
  convert(params: { agentKey: string; cacheKey: string; convert: () => Promise<Buffer> }): Promise<Buffer>;
};

export function createSandboxConversionGate(
  options: { atOnce?: number; now?: () => number } = {},
): SandboxConversionGate {
  const atOnce = options.atOnce ?? SANDBOX_CONVERSIONS_AT_ONCE;
  const now = options.now ?? Date.now;
  const perAgent = new KeyedAsyncQueue();
  const cache = new Map<string, CachedMarkdown>();
  let running = 0;
  const waiting: Array<() => void> = [];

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

  const withSlot = async <T>(task: () => Promise<T>): Promise<T> => {
    while (running >= atOnce) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };

  return {
    async convert({ agentKey, cacheKey, convert }) {
      const hit = cached(cacheKey);
      if (hit) {
        return hit;
      }
      return await perAgent.enqueue(agentKey, async () => {
        // A call queued behind the same file finds the Markdown its twin left.
        const queuedHit = cached(cacheKey);
        if (queuedHit) {
          return queuedHit;
        }
        const markdown = await withSlot(convert);
        remember(cacheKey, markdown);
        return markdown;
      });
    },
  };
}

/** The instance's one gate. */
export const sandboxConversionGate = createSandboxConversionGate();
