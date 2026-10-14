/**
 * Flush all model/provider caches.
 *
 * One operation, three surfaces:
 *   - runtime RPC  `models.flushCaches`  (UI "Flush caches" button, SDK/CLI)
 *   - agent tool   `oc_flush_model_caches` (the LLM, e.g. heal-models-providers)
 *   - signal       SIGUSR2                 (what both of the above send)
 *
 * The plugin runs in the same process as the runtime, so it raises SIGUSR2 on
 * its own pid. The runtime's SIGUSR2 handler (Player One run-loop.ts) clears the
 * in-memory core caches (auth-profile snapshots, model catalog, provider
 * runtime hooks, plugin manifest registry, model pricing, per-provider model
 * caches). That is now the only handler: the plugin's own listener, which
 * re-ran the curated-models scrub on this signal to reconcile config rows, went
 * with the scrub. No process re-exec, unlike the SIGUSR1 restart.
 *
 * This is the non-destructive recovery for "the picker/agent is using a stale
 * model or provider view": a retired model still listed, a refreshed token not
 * picked up, a catalogue edit not visible, a provider that won't go away.
 *
 * What was actually cleared is in the runtime's log, not in this response --
 * see the note on `triggerFlush` for why this surface cannot honestly say.
 */

import type { PlayerOnePluginApi } from "../../plugins/types.js";

/**
 * This reports that a flush was REQUESTED and deliberately names no caches
 * (#581).
 *
 * It used to answer with a hardcoded list, which had drifted to three missing
 * and one that named nothing at all: the runtime clears `cli-credentials`,
 * `image-model-discovery` and `providers-store-open` too, while
 * `player-one-models-disk-catalog` appears in no code anywhere -- it was in the
 * constant from the beginning (e7733fca6) and never corresponded to a cache.
 * The player-one-models extension has no SIGUSR2 handler and clears nothing. The
 * only other handler this plugin ever had was in the old `boot/init.ts`, re-running the
 * curated-models scrub -- reconciling config rows, not clearing a cache -- and
 * it was removed with that scrub. But the drift is the symptom. The defect is
 * that ANY list here is a prediction rather than a report, and would be even if
 * someone corrected it today:
 *
 *   - `process.kill(self, "SIGUSR2")` delivers on a LATER TICK. When this
 *     function returns, nothing has been cleared yet, so a list describes what
 *     is expected to happen, not what happened.
 *   - The signal fans out to independent handlers -- the runtime's core caches
 *     and the player-one-models disk catalogue -- so no single caller sees the union.
 *   - Each cache is cleared under its own try/catch, so a flush can partially
 *     fail; the runtime's result carries `failed` alongside `cleared`, and a
 *     constant cannot express that at all.
 *
 * The runtime already logs the truth, from the flush's own return value:
 * `model/provider caches flushed (cleared: ...; failed: ...)`. That log is the
 * authoritative record, and pointing at it beats restating a guess.
 *
 * Do not "improve" this by reinstating a list from
 * `agents/model-provider-cache.ts`. A copy of that list is a second place to
 * drift, and it would still be answering before the work had happened.
 */
function triggerFlush(): { signal: "SIGUSR2"; flush: "requested" } {
  // Raise SIGUSR2 on our own process; the runtime and player-one-models handlers each
  // clear their own caches when the signal is delivered.
  process.kill(process.pid, "SIGUSR2");
  // Named `flush` rather than `status`: the agent-tool envelope below has its
  // own `status: "ok"`, and a spread would have silently overwritten it.
  return { signal: "SIGUSR2", flush: "requested" };
}

/** Register the `models.flushCaches` runtime RPC (UI / SDK callers). */
export function registerModelCacheFlushMethod(api: PlayerOnePluginApi): void {
  (api as any).registerGatewayMethod(
    "models.flushCaches",
    async ({ respond }: { respond: (ok: boolean, payload: unknown) => void }) => {
      try {
        const result = triggerFlush();
        respond(true, { ok: true, ...result });
      } catch (err) {
        respond(false, {
          error: "flush_failed",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
}

/** Agent tool: `oc_flush_model_caches`. */
export function createFlushModelCachesTool() {
  return {
    name: "oc_flush_model_caches",
    label: "Flush Model & Provider Caches",
    description:
      "Flush every in-process model/provider cache without restarting the gateway: auth-profile snapshots, the model catalog, provider runtime hooks, the plugin manifest registry, model pricing, the per-provider model caches, and the curated-catalogue disk cache. Use when the live model/provider view is stale and the on-disk truth is already correct: a retired or removed model still showing in the picker, a just-refreshed token not taking effect, a catalogue/config edit not visible, or a provider that won't disconnect. It re-reads everything from disk on the next request. It does NOT change any config, credential, or catalogue — it only drops caches; if the underlying config is wrong, fix that first (this won't invent models that aren't there). Returns that the flush was requested; the signal is handled on the next tick, so read the gateway log line `model/provider caches flushed (cleared: ...)` for what was actually dropped.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const result = triggerFlush();
        return { status: "ok", ...result };
      } catch (e) {
        return {
          status: "error",
          error: "flush_failed",
          message: e instanceof Error ? e.message : String(e),
        };
      }
    },
  };
}
