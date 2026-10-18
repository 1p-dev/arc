import {
  chooseHarnessModel,
  type HarnessModelChoice,
  type HarnessModelRequest,
  type HarnessRoute,
  resolveHarnessRoute,
} from "../../agents/harness-model.js";
import { reconcileThinkLevel } from "../../auto-reply/thinking.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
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

/** The runtime refused a control outright, as opposed to failing to send it. */
function isRefusedControl(error: unknown): error is AcpRuntimeError {
  return error instanceof AcpRuntimeError && error.code === "ACP_BACKEND_UNSUPPORTED_CONTROL";
}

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

/**
 * The model a session's harness is asked for. The session's own model and an
 * operator route on scope `harness:<agent>` are pins; otherwise the catalogue's
 * recommended coding model for the harness's provider, never a hardcoded id.
 * Nothing for a per-token harness (gemini) without an operator route, so it
 * keeps its baked default rather than silently spending. The level written on
 * a rule's chain entry (`provider/model[level]`) comes with it.
 */
function resolveHarnessModelRequest(params: { cfg: PlayerOneConfig; meta: SessionAcpMeta }): {
  request?: HarnessModelRequest;
  thinking?: HarnessRoute["thinking"];
} {
  const explicit = resolveRuntimeOptionsFromMeta(params.meta).model;
  if (explicit) {
    return { request: { ref: explicit, source: "pin" } };
  }
  const routed = resolveHarnessRoute(params.meta.agent, { cfg: params.cfg });
  if (!routed) {
    return {};
  }
  return {
    request: { ref: routed.model, source: routed.source === "rule" ? "pin" : "catalogue" },
    ...(routed.thinking ? { thinking: routed.thinking } : {}),
  };
}

/**
 * The models the agent advertises for this session, and its current one, from
 * the runtime's status. A runtime with no status, a status that names none, or
 * a status read that fails all mean "no list": the model then goes unchecked.
 */
async function readAdvertisedModels(params: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
}): Promise<{ advertised?: string[]; agentDefault?: string }> {
  if (!params.runtime.getStatus) {
    return {};
  }
  try {
    const status = await params.runtime.getStatus({ handle: params.handle });
    return {
      ...(status.availableModels ? { advertised: status.availableModels } : {}),
      ...(status.currentModel ? { agentDefault: status.currentModel } : {}),
    };
  } catch (error) {
    log.info("could not read the harness's advertised models; sending the model unchecked", {
      backend: params.handle.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * chooseHarnessModel, with the notice worded by how the backend launches the
 * agent (an adapter Player One runs, or a CLI on PATH). The backend is asked only
 * when there is a notice to word; a failed or absent answer keeps the neutral
 * wording.
 */
async function chooseAdvertisedHarnessModel(params: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  request: HarnessModelRequest;
  advertised?: string[];
  agentDefault?: string;
}): Promise<HarnessModelChoice> {
  const input = {
    harness: params.meta.agent,
    request: params.request,
    advertised: params.advertised,
    agentDefault: params.agentDefault,
  };
  const choice = chooseHarnessModel(input);
  if (!choice.notice || !params.runtime.describeAgent) {
    return choice;
  }
  try {
    const agentSource = await params.runtime.describeAgent({
      agent: params.meta.agent,
      cwd: params.handle.cwd ?? params.meta.cwd,
    });
    return agentSource ? chooseHarnessModel({ ...input, agentSource }) : choice;
  } catch (error) {
    log.info("could not tell how the harness is launched; keeping the neutral notice", {
      backend: params.handle.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return choice;
  }
}

/**
 * The model a session's harness will be sent, chosen from what its agent
 * advertises (chooseHarnessModel), with the one-line notice when it is not the
 * one asked for. Undefined when the harness is asked for no model. The spawn
 * reads it once the session exists, so its first status line can name the
 * mismatch before the first turn; the turn makes the same choice when it sends.
 */
export async function chooseSessionHarnessModel(params: {
  cfg: PlayerOneConfig;
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
}): Promise<HarnessModelChoice | undefined> {
  if (!params.runtime.getStatus) {
    return undefined;
  }
  const { request } = resolveHarnessModelRequest(params);
  if (!request) {
    return undefined;
  }
  const { advertised, agentDefault } = await readAdvertisedModels(params);
  return await chooseAdvertisedHarnessModel({ ...params, request, advertised, agentDefault });
}

export async function applyManagerRuntimeControls(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  getCachedRuntimeState: (sessionKey: string) => CachedRuntimeState | null;
  /** Test seam; defaults to the host platform. */
  platform?: NodeJS.Platform;
}): Promise<{ modelNotice?: string; currentModel?: string }> {
  const platform = params.platform ?? process.platform;
  let options = resolveRuntimeOptionsFromMeta(params.meta);
  // The effort the harness runs at is the level on the rule's entry, clamped to
  // what the model can express, the same clamp every attempt applies. Absent,
  // the per-harness default below.
  const { request: modelRequest, thinking } = resolveHarnessModelRequest(params);
  let routedThinking: string | undefined;
  if (!options.model && modelRequest) {
    options = { ...options, model: modelRequest.ref };
    if (thinking) {
      const slash = modelRequest.ref.indexOf("/");
      routedThinking = reconcileThinkLevel({
        level: thinking,
        provider: slash > 0 ? modelRequest.ref.slice(0, slash) : undefined,
        model: slash > 0 ? modelRequest.ref.slice(slash + 1) : modelRequest.ref,
      }).level;
    }
  }
  // Translate the model (router/catalogue ref OR an explicit per-session id) into the
  // harness CLI's own namespace — the single source for that mapping is the curated
  // catalogue (harnessModelIdFor), never the acpx runtime.
  if (options.model) {
    options = { ...options, model: harnessModelIdFor(params.meta.agent, options.model) };
  }
  // Controls the session did not set itself: the platform's defaults and the
  // level on the routed entry. A harness that refuses one keeps its own
  // setting and the turn runs, as with a refused routed model below; a
  // refused control the session set aborts the turn.
  let defaultedMode = false;
  const defaultedConfigKeys = new Set<string>();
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
          // The ACP effort category. The acpx backend sends it under the
          // codex adapter's own option id (`reasoning_effort`); acpx itself
          // renames it only for the legacy adapter. Keep effort separate from
          // the model ID.
          // The routed entry's own level when the operator wrote one; high,
          // the platform's resting effort for autonomous work, otherwise.
          thought_level: routedThinking ?? "high",
        },
      };
      defaultedConfigKeys.add("thought_level");
    }
    // Codex's own inner sandbox (bubblewrap) cannot run inside a tenant
    // container: bwrap needs user/net-namespace privileges the unprivileged
    // gateway user does not have and fails with "bwrap: loopback: Failed
    // RTM_NEWADDR: Operation not permitted", after which codex silently
    // degrades. The harness runs as the gateway user in its workspace, same
    // principle as Claude Code's auto-approved permission mode, so default
    // codex ACP sessions to the adapter's no-inner-sandbox mode. Linux-only:
    // that is where tenants run, and elsewhere codex's own sandbox still adds
    // value. An explicit per-session runtimeMode always wins.
    if (!normalizeText(options.runtimeMode) && platform === "linux") {
      options = { ...options, runtimeMode: "agent-full-access" };
      defaultedMode = true;
    }
  }
  // The signature is taken from the model ASKED for, so the advertised-model
  // check below runs once per handle (and again only when the ask changes).
  const signature = buildRuntimeControlSignature(options);
  const cached = params.getCachedRuntimeState(params.sessionKey);
  if (cached?.appliedControlSignature === signature) {
    return {};
  }

  const capabilities = await resolveManagerRuntimeCapabilities({
    runtime: params.runtime,
    handle: params.handle,
  });
  // Send only a model the agent advertises (old tracker #852). A pin it lacks
  // is dropped, so the agent keeps its own default, and a catalogue default it
  // lacks becomes the newest catalogue row it offers; either way the notice
  // says so. An agent that states no list gets the model as before.
  let modelNotice: string | undefined;
  // The model the agent reports as current once the controls are applied, as
  // the runtime's status states it (old tracker #852). `reportedBefore` is the
  // agent's current model before anything is sent.
  let reportedBefore: string | undefined;
  let currentModel: string | undefined;
  let modelApplied = false;
  if (modelRequest && options.model) {
    const { advertised, agentDefault } = await readAdvertisedModels(params);
    reportedBefore = agentDefault;
    const choice = await chooseAdvertisedHarnessModel({ ...params, request: modelRequest, advertised, agentDefault });
    // No model means none is sent, and the agent keeps its own default.
    options = { ...options, model: choice.model };
    if (!choice.model) {
      currentModel = reportedBefore;
    }
    if (choice.notice) {
      modelNotice = choice.notice;
      log.warn(choice.notice, { backend: params.handle.backend || params.meta.backend, sessionKey: params.sessionKey });
    }
  }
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
          try {
            await params.runtime.setMode({
              handle: params.handle,
              mode: runtimeMode,
            });
          } catch (err) {
            if (!defaultedMode || !isRefusedControl(err)) {
              throw err;
            }
            log.warn("harness refused the platform's default mode; keeping its own", {
              backend,
              mode: runtimeMode,
              error: err.message,
            });
          }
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
                currentModel = reportedBefore;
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
              if (key === "model") {
                modelApplied = true;
              }
            } catch (err) {
              if (key === "model") {
                currentModel = reportedBefore;
                // The last net: the id was advertised (or no list was stated) and
                // the harness still refused it. That must NOT fail the turn, so
                // the harness keeps its default, and the log says so.
                log.warn("harness rejected routed model; keeping its default", {
                  backend,
                  value,
                  error: err instanceof Error ? err.message : String(err),
                });
                continue;
              }
              if (defaultedConfigKeys.has(key) && isRefusedControl(err)) {
                // Not sent again while the controls stay the same: the
                // signature below is stored as for an accepted one.
                log.warn("harness refused the default for a config option; keeping its own", {
                  backend,
                  key,
                  value,
                  error: err.message,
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
    // let the prompt run. Deterministic failures (unsupported control/key,
    // and a harness refusing a control the operator set, which the runtime
    // types as ACP_BACKEND_UNSUPPORTED_CONTROL) still abort the turn.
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
      return modelNotice ? { modelNotice } : {};
    }
    throw error;
  }

  if (cached) {
    cached.appliedControlSignature = signature;
  }
  // A model was sent to an agent that reports one: record what it now says,
  // not what was asked for. One status read, only on this path.
  if (modelApplied && reportedBefore !== undefined) {
    currentModel = (await readAdvertisedModels(params)).agentDefault;
  }
  return {
    ...(modelNotice ? { modelNotice } : {}),
    ...(currentModel ? { currentModel } : {}),
  };
}
