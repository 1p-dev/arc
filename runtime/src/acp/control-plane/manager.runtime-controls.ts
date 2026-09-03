import { resolveHarnessRoute } from "../../agents/harness-model.js";
import { reconcileThinkLevel } from "../../auto-reply/thinking.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { EasyConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { AcpRuntimeError, withAcpRuntimeErrorBoundary } from "../runtime/errors.js";
import type { AcpRuntime, AcpRuntimeCapabilities, AcpRuntimeHandle } from "../runtime/types.js";
import type { SessionAcpMeta } from "./manager.types.js";
import { createUnsupportedControlError, isRecoverableAcpxExitMessage } from "./manager.utils.js";
import type { CachedRuntimeState } from "./runtime-cache.js";
import {
  buildRuntimeConfigOptionPairs,
  buildRuntimeControlSignature,
  normalizeText,
  resolveRuntimeOptionsFromMeta,
} from "./runtime-options.js";

const log = createSubsystemLogger("acp/runtime-controls");

export async function resolveManagerRuntimeCapabilities(params: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
}): Promise<AcpRuntimeCapabilities> {
  let reported: AcpRuntimeCapabilities | undefined;
  if (params.runtime.getCapabilities) {
    reported = await withAcpRuntimeErrorBoundary({
      run: async () => await params.runtime.getCapabilities!({ handle: params.handle }),
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "Could not read ACP runtime capabilities.",
    });
  }
  const controls = new Set<AcpRuntimeCapabilities["controls"][number]>(reported?.controls ?? []);
  if (params.runtime.setMode) {
    controls.add("session/set_mode");
  }
  if (params.runtime.setConfigOption) {
    controls.add("session/set_config_option");
  }
  if (params.runtime.getStatus) {
    controls.add("session/status");
  }
  const normalizedKeys = (reported?.configOptionKeys ?? [])
    .map((entry) => normalizeText(entry))
    .filter(Boolean) as string[];
  return {
    controls: [...controls].toSorted(),
    ...(normalizedKeys.length > 0 ? { configOptionKeys: normalizedKeys } : {}),
  };
}

export async function applyManagerRuntimeControls(params: {
  cfg: EasyConfig;
  sessionKey: string;
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  getCachedRuntimeState: (sessionKey: string) => CachedRuntimeState | null;
  /** Test seam; defaults to the host platform. */
  platform?: NodeJS.Platform;
}): Promise<void> {
  const platform = params.platform ?? process.platform;
  let options = resolveRuntimeOptionsFromMeta(params.meta);
  // No explicit per-session model? Resolve the harness's model from the Model Router +
  // curated catalogue (operator route on scope `harness:<agent>` wins; else the catalogue's
  // recommended coding model for the harness's provider) — never a hardcoded id. Left unset
  // for per-token harnesses (gemini) without an operator route, so the harness keeps its
  // baked default rather than silently spending. The acpx layer normalises the ref format.
  // The level written on that rule's chain entry (`provider/model[level]`)
  // is the effort the harness runs at; clamped to what the model can express,
  // the same clamp every attempt applies. Absent, the per-harness default below.
  let routedThinking: string | undefined;
  if (!options.model) {
    const routed = resolveHarnessRoute(params.meta.agent, { cfg: params.cfg });
    if (routed) {
      options = { ...options, model: routed.model };
      if (routed.thinking) {
        const slash = routed.model.indexOf("/");
        routedThinking = reconcileThinkLevel({
          level: routed.thinking,
          provider: slash > 0 ? routed.model.slice(0, slash) : undefined,
          model: slash > 0 ? routed.model.slice(slash + 1) : routed.model,
        }).level;
      }
    }
  }
  // Translate the model (router/catalogue ref OR an explicit per-session id) into the
  // harness CLI's own namespace — the single source for that mapping is the curated
  // catalogue (harnessModelIdFor), never the acpx runtime.
  if (options.model) {
    options = { ...options, model: harnessModelIdFor(params.meta.agent, options.model) };
  }
  if (params.meta.agent === "codex") {
    const extras = options.backendExtras ?? {};
    const hasExplicitEffort = ["thought_level", "reasoning_effort", "effort"].some(
      (key) => normalizeText(extras[key]) !== undefined,
    );
    if (!hasExplicitEffort) {
      options = {
        ...options,
        backendExtras: {
          ...extras,
          // ACPX maps this compatibility key to the Codex adapter's
          // `reasoning_effort` option. Keep effort separate from the model ID.
          // The routed entry's own level when the operator wrote one; high,
          // the platform's resting effort for autonomous work, otherwise.
          thought_level: routedThinking ?? "high",
        },
      };
    }
    // Codex's own inner sandbox (bubblewrap) cannot run inside the Linux
    // runtime-principal identity boundary: bwrap needs user/net-namespace
    // privileges the unprivileged principal does not have and fails with
    // "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted", after
    // which codex silently degrades. Under isolation the OS principal IS the
    // sandbox (workspace-scoped ACLs), same principle as Claude Code's
    // auto-approved permission mode, so default codex ACP sessions to the
    // adapter's no-inner-sandbox mode. Linux-only: that is the only platform
    // with runtime principals, and elsewhere codex's own sandbox still adds
    // value. An explicit per-session runtimeMode always wins.
    if (!normalizeText(options.runtimeMode) && platform === "linux") {
      options = { ...options, runtimeMode: "agent-full-access" };
    }
  }
  const signature = buildRuntimeControlSignature(options);
  const cached = params.getCachedRuntimeState(params.sessionKey);
  if (cached?.appliedControlSignature === signature) {
    return;
  }

  const capabilities = await resolveManagerRuntimeCapabilities({
    runtime: params.runtime,
    handle: params.handle,
  });
  const backend = params.handle.backend || params.meta.backend;
  const runtimeMode = normalizeText(options.runtimeMode);
  const configOptions = buildRuntimeConfigOptionPairs(options);
  const advertisedKeys = new Set(
    (capabilities.configOptionKeys ?? []).map((entry) => normalizeText(entry)).filter(Boolean) as string[],
  );

  try {
    await withAcpRuntimeErrorBoundary({
      run: async () => {
        if (runtimeMode) {
          if (!capabilities.controls.includes("session/set_mode") || !params.runtime.setMode) {
            throw createUnsupportedControlError({
              backend,
              control: "session/set_mode",
            });
          }
          await params.runtime.setMode({
            handle: params.handle,
            mode: runtimeMode,
          });
        }

        if (configOptions.length > 0) {
          if (!capabilities.controls.includes("session/set_config_option") || !params.runtime.setConfigOption) {
            throw createUnsupportedControlError({
              backend,
              control: "session/set_config_option",
            });
          }
          for (const [key, value] of configOptions) {
            if (advertisedKeys.size > 0 && !advertisedKeys.has(key)) {
              if (key === "model") {
                // Best-effort: the harness exposes no model control — keep its default
                // rather than failing the turn.
                log.info("harness exposes no model control; keeping its default", { backend });
                continue;
              }
              throw new AcpRuntimeError(
                "ACP_BACKEND_UNSUPPORTED_CONTROL",
                `ACP backend "${backend}" does not accept config key "${key}".`,
              );
            }
            try {
              await params.runtime.setConfigOption({
                handle: params.handle,
                key,
                value,
              });
            } catch (err) {
              if (key === "model") {
                // The routed model is an optimisation: harness CLIs have their OWN model
                // namespace, so a catalogue/operator id the harness rejects (e.g. an
                // unmapped tier) must NOT fail the turn — fall back to the harness default.
                log.info("harness rejected routed model; keeping its default", {
                  backend,
                  value,
                  error: err instanceof Error ? err.message : String(err),
                });
                continue;
              }
              throw err;
            }
          }
        }
      },
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "Could not apply ACP runtime options before turn execution.",
    });
  } catch (error) {
    // Dead-owner tolerance: with runtime isolation the detached acpx queue
    // owner rarely survives between invocations (its transport-session cgroup
    // is torn down), so pre-prompt control verbs can fail with a bare acpx
    // exit even though the upcoming `prompt` will revive the session and
    // re-apply recorded options itself. Failing the whole turn here turned a
    // recoverable state into "acpx exited with code 1". Skip the controls for
    // this turn (signature stays unset, so they are retried next turn) and
    // let the prompt run. Deterministic failures (unsupported control/key)
    // still abort the turn.
    const message = error instanceof Error ? error.message : String(error);
    if (
      error instanceof AcpRuntimeError &&
      error.code !== "ACP_BACKEND_UNSUPPORTED_CONTROL" &&
      isRecoverableAcpxExitMessage(message)
    ) {
      log.warn("skipping runtime controls for this turn after a recoverable acpx failure", {
        backend,
        sessionKey: params.sessionKey,
        error: message,
      });
      return;
    }
    throw error;
  }

  if (cached) {
    cached.appliedControlSignature = signature;
  }
}
