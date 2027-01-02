/**
 * The passthrough agent's two hooks: the provider-test model override, and the
 * missing-model alert raised when a blank-model passthrough request has
 * exhausted every fallback candidate. The event it consumes is emitted by
 * `passthrough-model-alert.ts` beside it.
 *
 * Moved from the plugin in plugin-migration chunk 16 (`src/hooks/passthrough.ts`);
 * the body is the plugin's. `plugin/index.ts` still calls the installer,
 * through the `player-one/plugin-sdk/player-one-operator-channel` seam, because the runtime
 * has no core-side typed-hook registration -- chunk 22 owns that design, and
 * deletes the call.
 */
import { isOperatorNoticeCoolingDown, notifySiteAssist } from "../channels/operator/registry.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_TEST_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:test:`;
const PASSTHROUGH_MODEL_ALERT_DEDUPE_KEY = "system:passthrough-missing-model";
const PASSTHROUGH_MODEL_ALERT_MESSAGE =
  "Passthrough has no valid model. Fold indexing and other background services are failing. Fix its model routing now.";
const PASSTHROUGH_MODEL_ALERT_PROMPT =
  "Generic passthrough requests with no model specified are failing because the resolved route has no available model. Fix passthrough model routing now: inspect the available models and routing rules, route generic passthrough requests to a working model, save the change, and verify a generic passthrough request succeeds so Fold indexing resumes. Leave requests with an explicitly selected model unchanged.";

/**
 * Install the passthrough provider-test model hook.
 *
 *   - **Passthrough agent provider tests** (the UI sets a session key like
 *     `agent:passthrough:test:<provider>/<model>` to spin up a one-shot
 *     bare-LLM session for connection testing). When the session key
 *     matches that prefix, we strip the test- prefix and route the call
 *     to the requested provider/model with `disableFailover: true` so
 *     the test sees the real error if the provider's down.
 * Cleanup of stale passthrough sessions is owned by `startPassthroughReaper`
 * (72h retention, hourly sweep). The old `agent_end` hook approach was
 * unreliable and left thousands of orphan transcripts.
 */
export function installPassthroughHook(api: PlayerOnePluginApi): void {
  // The UI identifies pending provider tests via the session key convention:
  //   agent:passthrough:test:<provider>/<model>
  api.on("before_model_resolve", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";

    if (ctx.agentId === PASSTHROUGH_AGENT_ID) {
      // Explicit test override via session key convention
      if (sessionKey.startsWith(PASSTHROUGH_TEST_PREFIX)) {
        const suffix = sessionKey.slice(PASSTHROUGH_TEST_PREFIX.length);
        const slashIdx = suffix.indexOf("/");
        if (slashIdx >= 0) {
          const providerOverride = suffix.slice(0, slashIdx);
          const modelOverride = suffix.slice(slashIdx + 1);
          if (providerOverride && modelOverride) {
            api.logger.info(`passthrough: model override → ${providerOverride}/${modelOverride}`);
            return { providerOverride, modelOverride, disableFailover: true };
          }
        }
      }
    }
    return undefined;
  });

  // The OpenAI-compatible ingress emits this aggregate event only after a
  // blank-model passthrough request has exhausted every fallback candidate.
  // Attempt-level failures and explicitly selected models stay silent.
  api.on("agent_end", async (event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (ctx.agentId !== PASSTHROUGH_AGENT_ID) {
      return;
    }
    if (sessionKey.startsWith(PASSTHROUGH_TEST_PREFIX)) {
      return;
    }
    if (event.success !== false || event.terminal !== true) {
      return;
    }
    if (event.failureReason !== "model_not_found" || event.implicitModel !== true) {
      return;
    }

    try {
      if (isOperatorNoticeCoolingDown(PASSTHROUGH_MODEL_ALERT_DEDUPE_KEY)) {
        return;
      }
      await notifySiteAssist({
        message: PASSTHROUGH_MODEL_ALERT_MESSAGE,
        prompt: PASSTHROUGH_MODEL_ALERT_PROMPT,
        buttonLabel: "Fix with Arc",
        dedupeKey: PASSTHROUGH_MODEL_ALERT_DEDUPE_KEY,
        source: {
          kind: "agent",
          agentId: PASSTHROUGH_AGENT_ID,
          sessionKey: sessionKey || undefined,
        },
        urgency: "urgent",
        reason: "Background services model is unavailable.",
      });
    } catch (error) {
      api.logger.error(`passthrough: failed to create missing-model alert: ${String(error)}`);
    }
  });
}
