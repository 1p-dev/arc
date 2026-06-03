/**
 * Flush all model/provider caches.
 *
 * One operation, three surfaces:
 *   - gateway RPC  `models.flushCaches`  (UI "Flush caches" button, SDK/CLI)
 *   - agent tool   `oc_flush_model_caches` (the LLM, e.g. heal-models-providers)
 *   - signal       SIGUSR2                 (what both of the above send)
 *
 * The plugin runs in the same process as the gateway, so it raises SIGUSR2 on
 * its own pid. The gateway's SIGUSR2 handler (openclaw run-loop.ts) clears the
 * in-memory core caches (auth-profile snapshots, model catalog, provider
 * runtime hooks, plugin manifest registry, model pricing, per-provider model
 * caches); the easy-models extension clears its on-disk curated-catalogue cache
 * on the same signal. No process re-exec, unlike the SIGUSR1 restart.
 *
 * This is the non-destructive recovery for "the picker/agent is using a stale
 * model or provider view": a retired model still listed, a refreshed token not
 * picked up, a catalogue edit not visible, a provider that won't go away.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

/** Caches dropped by a flush — reported back so callers can show what happened. */
const FLUSHED_CACHES = [
  "auth-profile-snapshots",
  "model-catalog",
  "provider-runtime-hooks",
  "plugin-manifest-registry",
  "model-pricing",
  "chutes-models",
  "opencode-zen-models",
  "easy-models-disk-catalog",
] as const;

function triggerFlush(): { signal: "SIGUSR2"; caches: string[] } {
  // Raise SIGUSR2 on our own process; the gateway + easy-models handlers run
  // synchronously inside the same process and clear their respective caches.
  process.kill(process.pid, "SIGUSR2");
  return { signal: "SIGUSR2", caches: [...FLUSHED_CACHES] };
}

/** Register the `models.flushCaches` gateway RPC (UI / SDK callers). */
export function registerModelCacheFlushMethod(api: OpenClawPluginApi): void {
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
      "Flush every in-process model/provider cache without restarting the gateway: auth-profile snapshots, the model catalog, provider runtime hooks, the plugin manifest registry, model pricing, the per-provider model caches, and the curated-catalogue disk cache. Use when the live model/provider view is stale and the on-disk truth is already correct: a retired or removed model still showing in the picker, a just-refreshed token not taking effect, a catalogue/config edit not visible, or a provider that won't disconnect. It re-reads everything from disk on the next request. It does NOT change any config, credential, or catalogue — it only drops caches; if the underlying config is wrong, fix that first (this won't invent models that aren't there). Returns the list of caches cleared.",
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
