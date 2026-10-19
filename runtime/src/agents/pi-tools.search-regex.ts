/**
 * Regular-expression matching for `sandbox_search`, off the gateway's thread.
 *
 * JavaScript's RegExp backtracks, so an innocent-looking pattern such as
 * `(\w+\s?)*$` takes exponential time on an ordinary line of prose: about 1.8
 * times longer for each extra character, 66 s for 37 characters (sandbox
 * audit, 2026-10-19). A test running on the gateway's own thread cannot be
 * interrupted, and every chat on the instance froze while it ran. So the
 * pattern runs in a worker thread, the gateway waits for each file's answer
 * only until the search's deadline, and then it terminates the worker, which
 * V8 interrupts mid-backtrack within a few milliseconds.
 *
 * Why a worker and not a linear-time engine: none is in the dependencies (no
 * re2, re2js or re2-wasm), V8's own linear engine sits behind an experimental
 * startup flag, and `security/safe-regex.ts` is a heuristic for nested
 * quantifiers that polynomial patterns pass. Why not `vm` with a timeout: it
 * interrupts the pattern too, but holds the gateway's thread for the whole
 * budget. A worker costs about 30 ms to start and 0.1 ms per file.
 *
 * The worker is started from source text (`eval`), as in
 * `player-one-db/sqlite-snapshot.ts`, so it needs no build entry of its own.
 *
 * A worker is a thread at full CPU for up to the search's deadline, so the
 * process holds at most MAX_CONCURRENT_REGEX_SEARCHES of them, counted in a
 * process-wide singleton (a plugin bundle's copy of this module shares it),
 * and each runs under WORKER_RESOURCE_LIMITS. A search that finds no free slot
 * is told so at once and the tool matches it as literal text: waiting would
 * spend the search's own deadline behind somebody else's pattern.
 */
import { Worker } from "node:worker_threads";
import { TimeoutError } from "../infra/timeout.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { SearchBudget, SearchLineMatcher } from "./pi-tools.search-match.js";

const REGEX_FLAGS = "i";

/** The most regex searches holding a worker at once, across the process. */
export const MAX_CONCURRENT_REGEX_SEARCHES = 2;

/**
 * Each worker's heap and stack. A search sends one file at a time, at most
 * 512 KB of text with every line clipped to 4096 characters; 131,072 short
 * lines matched in 47 ms under these limits (2026-10-19).
 */
export const WORKER_RESOURCE_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 32,
  maxYoungGenerationSizeMb: 8,
  stackSizeMb: 4,
});

const REGEX_SLOTS_KEY = Symbol.for("player-one.agents.sandbox-search.regex-slots");

/** Built on first use: the count of regex searches holding a slot now. */
function regexSlots(): { held: number } {
  return resolveGlobalSingleton(REGEX_SLOTS_KEY, () => ({ held: 0 }));
}

/** The worker body: plain CommonJS, run as an `eval` worker. */
const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const pattern = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", ({ texts, maxHits }) => {
  const indices = [];
  for (let i = 0; i < texts.length && indices.length < maxHits; i += 1) {
    if (pattern.test(texts[i])) {
      indices.push(i);
    }
  }
  parentPort.postMessage(indices);
});
`;

type MatchRequest = { texts: readonly string[]; maxHits: number };

/** One request to the worker, answered by its next message, error or exit. */
function askWorker(worker: Worker, request: MatchRequest): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const settle = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const onMessage = (indices: number[]) => {
      settle();
      resolve(indices);
    };
    const onError = (error: Error) => {
      settle();
      reject(error);
    };
    const onExit = (code: number) => {
      settle();
      reject(new Error(`sandbox_search regex worker exited with code ${code}`));
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    worker.postMessage(request);
  });
}

/** A worker error with no request in flight; the request that meets the dead worker reports it. */
function ignoreIdleWorkerError(): void {}

/**
 * A case-insensitive regex matcher whose pattern runs in a worker thread. Not
 * ok for a pattern RegExp refuses (compiling on this thread parses the pattern
 * without running it, so the refusal costs nothing), or when every regex slot
 * is held. An ok matcher holds a slot until `close`.
 */
export function createRegexLineMatcher(
  source: string,
  budget: SearchBudget,
): { ok: true; matcher: SearchLineMatcher } | { ok: false; reason: "invalid" | "busy" } {
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, REGEX_FLAGS);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const slots = regexSlots();
  if (slots.held >= MAX_CONCURRENT_REGEX_SEARCHES) {
    return { ok: false, reason: "busy" };
  }
  slots.held += 1;
  const workerData = { source: pattern.source, flags: pattern.flags };
  let worker: Worker | undefined;
  let closed = false;

  const start = (): Worker => {
    // Not unref'd: a one-shot run whose only pending work is this search would
    // exit under it. The tool closes the matcher when the search ends.
    const started = new Worker(REGEX_WORKER_SOURCE, {
      eval: true,
      workerData,
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });
    started.on("error", ignoreIdleWorkerError);
    started.once("exit", () => {
      if (worker === started) {
        worker = undefined;
      }
    });
    worker = started;
    return started;
  };

  const stopWorker = async (): Promise<void> => {
    const active = worker;
    worker = undefined;
    if (active) {
      await active.terminate();
    }
  };

  const matcher: SearchLineMatcher = {
    match: async (texts, maxHits) => {
      if (closed || budget.spent()) {
        return { indices: [], stopped: true };
      }
      const active = worker ?? start();
      try {
        const indices = await budget.within(() => askWorker(active, { texts, maxHits }));
        return { indices, stopped: false };
      } catch (error) {
        // The worker may still be inside the pattern: stop it rather than let
        // it burn a core for an answer nobody is waiting for.
        await stopWorker();
        if (TimeoutError.is(error) || budget.signal?.aborted) {
          return { indices: [], stopped: true };
        }
        throw error;
      }
    },
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await stopWorker();
      } finally {
        slots.held -= 1;
      }
    },
  };
  return { ok: true, matcher };
}
