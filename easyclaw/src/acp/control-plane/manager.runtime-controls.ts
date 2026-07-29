import { resolveHarnessModel } from "../../agents/harness-model.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { OpenClawConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { AcpRuntimeError, withAcpRuntimeErrorBoundary } from "../runtime/errors.js";
import type { AcpRuntime, AcpRuntimeCapabilities, AcpRuntimeHandle } from "../runtime/types.js";
import type { SessionAcpMeta } from "./manager.types.js";
import { createUnsupportedControlError } from "./manager.utils.js";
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
  cfg: OpenClawConfig;
  sessionKey: string;
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  getCachedRuntimeState: (sessionKey: string) => CachedRuntimeState | null;
}): Promise<void> {
  let options = resolveRuntimeOptionsFromMeta(params.meta);
  // No explicit per-session model? Resolve the harness's model from the Model Router +
  // curated catalogue (operator route on scope `harness:<agent>` wins; else the catalogue's
  // recommended coding model for the harness's provider) — never a hardcoded id. Left unset
  // for per-token harnesses (gemini) without an operator route, so the harness keeps its
  // baked default rather than silently spending. The acpx layer normalises the ref format.
  if (!options.model) {
    const resolvedModel = resolveHarnessModel(params.meta.agent, { cfg: params.cfg });
    if (resolvedModel) {
      options = { ...options, model: resolvedModel };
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
          thought_level: "high",
        },
      };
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
    (capabilities.configOptionKeys ?? [])
      .map((entry) => normalizeText(entry))
      .filter(Boolean) as string[],
  );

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
        if (
          !capabilities.controls.includes("session/set_config_option") ||
          !params.runtime.setConfigOption
        ) {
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

  if (cached) {
    cached.appliedControlSignature = signature;
  }
}
