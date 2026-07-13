import * as path from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";

import { notifySiteAssist } from "../operatorChannel.js";
import { getVoiceModelOverride } from "../voice-sessions.js";
import { getStateDir } from "../tools/debug-utils.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_TEST_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:test:`;
const PASSTHROUGH_MODEL_ALERT_DEDUPE_KEY = "system:passthrough-missing-model";
const PASSTHROUGH_MODEL_ALERT_MESSAGE =
  "Passthrough has no valid model. Fold indexing and other background services are failing. Fix its model routing now.";
const PASSTHROUGH_MODEL_ALERT_PROMPT =
  "Generic passthrough requests with no model specified are failing because the resolved route has no available model. Fix passthrough model routing now: inspect the available models and routing rules, route generic passthrough requests to a working model, save the change, and verify a generic passthrough request succeeds so Fold indexing resumes. Leave requests with an explicitly selected model unchanged.";

/**
 * Install the `before_model_resolve` hook. Two distinct concerns share a
 * single EasyClaw hook:
 *
 *   - **Passthrough agent provider tests** (the UI sets a session key like
 *     `agent:passthrough:test:<provider>/<model>` to spin up a one-shot
 *     bare-LLM session for connection testing). When the session key
 *     matches that prefix, we strip the test- prefix and route the call
 *     to the requested provider/model with `disableFailover: true` so
 *     the test sees the real error if the provider's down.
 *   - **Voice sessions** route to a per-session model override stored
 *     when the voice runtime starts (so the operator can pick a model
 *     in the voice settings panel without changing the agent's default).
 *
 * Cleanup of stale passthrough sessions is owned by `startPassthroughReaper`
 * (12h retention, hourly sweep) — the old `agent_end` hook approach was
 * unreliable and left thousands of orphan transcripts.
 */
export function installPassthroughHook(api: OpenClawPluginApi): void {
  // Map of sessionKey → { provider, model } for pending provider tests.
  // Set by the UI via the test session key convention:
  //   agent:passthrough:test:<provider>/<model>
  // Does the session have an explicit session-level model override (the
  // model-switch tool / composer picker writes sessionEntry.modelOverride)?
  // Cached read-only view, same pattern as getLoadedTools.
  const sessionHasModelOverride = (agentId: string, sessionKey: string): boolean => {
    if (!agentId || !sessionKey) return false;
    try {
      const storePath = path.join(getStateDir(), "agents", agentId, "sessions", "sessions.json");
      const entry = SessionStore.get(storePath, sessionKey);
      return Boolean((entry?.modelOverride as string | undefined)?.trim());
    } catch {
      return false;
    }
  };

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

    const voiceOverride = getVoiceModelOverride(sessionKey);
    if (!voiceOverride) {
      return undefined;
    }
    // The voice settings model is the per-call DEFAULT, not a clamp. Two things
    // outrank it, and when either applies the voice model yields:
    //   1. An operator-configured route for this voice context -- a voice=on
    //      rule, a per-chat route, or a scoped activation. The gateway resolves
    //      the route and passes its source on the hook ctx; any source other
    //      than the bare default/platform fallback means voice was routed
    //      deliberately, so the route wins (the operator's intent).
    //   2. An explicit mid-call model switch (the models tool / composer picker
    //      writes sessionEntry.modelOverride) -- "switch to Opus" must stick.
    const routeSource = typeof ctx.routeSource === "string" ? ctx.routeSource : "";
    if (routeSource === "rule" || routeSource === "session" || routeSource === "activation") {
      api.logger.info(
        `voice: model route (${routeSource}) governs this call -- voice settings model yields (${sessionKey})`,
      );
      return undefined;
    }
    const agentId = typeof ctx.agentId === "string" ? ctx.agentId : "";
    if (sessionHasModelOverride(agentId, sessionKey)) {
      api.logger.info(
        `voice: session model override set -- voice settings model yields (${sessionKey})`,
      );
      return undefined;
    }
    return voiceOverride;
  });

  // The OpenAI-compatible ingress emits this aggregate event only after a
  // blank-model passthrough request has exhausted every fallback candidate.
  // Attempt-level failures and explicitly selected models stay silent.
  api.on("agent_end", async (event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (ctx.agentId !== PASSTHROUGH_AGENT_ID) return;
    if (sessionKey.startsWith(PASSTHROUGH_TEST_PREFIX)) return;
    if (event.success !== false || event.terminal !== true) return;
    if (event.failureReason !== "model_not_found" || event.implicitModel !== true) return;

    try {
      await notifySiteAssist({
        message: PASSTHROUGH_MODEL_ALERT_MESSAGE,
        prompt: PASSTHROUGH_MODEL_ALERT_PROMPT,
        buttonLabel: "Fix with Easy",
        dedupeKey: PASSTHROUGH_MODEL_ALERT_DEDUPE_KEY,
        source: {
          kind: "agent",
          agentId: PASSTHROUGH_AGENT_ID,
          sessionKey: sessionKey || undefined,
        },
        urgency: "critical",
      });
    } catch (error) {
      api.logger.error(`passthrough: failed to create missing-model alert: ${String(error)}`);
    }
  });
}
