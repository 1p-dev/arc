import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { displayHarnessModelRef } from "../../agents/harness-chat-model/model-ref.js";
import { lastOwnOfferedModels, type OwnOfferedModels } from "../../agents/harness-chat-model/own-offered-models.js";
import {
  chooseHarnessModel,
  type HarnessModelChoice,
  type HarnessModelFailure,
  type HarnessModelRequest,
  type HarnessRoute,
  resolveHarnessRoute,
  resolveHarnessRuleThinking,
} from "../../agents/harness-model.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { builtInProfileOf, resolveProfileEntryThinking } from "../../agents/routing/profiles.js";
import {
  formatRemovedHarnessModelRefusal,
  removedAccountRecordIfSingleStore,
} from "../../agents/routing/removed-account-refusal.js";
import { wasRemovedInArc } from "../../agents/routing/removed-accounts.js";
import { reconcileThinkLevel } from "../../auto-reply/thinking.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import {
  HARNESS_EFFORT_CATEGORY,
  type HarnessDefinition,
  harnessDefinitionOf,
  harnessOwnModelDefaultEffort,
  harnessOwnModelOf,
  harnessOwnModelRef,
} from "../../canon/harnesses/index.js";
import { curatedEffortDefaultOf, harnessModelIdFor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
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
 * `harnessModelIdFor` for a session: behind Arc's endpoint, a model the session's served list holds goes by the name
 * that list gives it, or by its id when it gives none (a row that took a default and waits for evidence,
 * `gateway/harness-pool/served-models.ts`), so a pick reaches the model it names whatever the live catalogue now calls
 * it. Anything else, a tier name included, is translated by the catalogue as before.
 */
export function harnessSessionModelId(agent: string, sessionKey: string | undefined, ref: string): string {
  const trimmed = ref.trim();
  const id = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const served = sessionKey ? readHarnessSessionEndpointAccess(sessionKey)?.models?.served : undefined;
  const model = id ? served?.find((candidate) => candidate.id === id) : undefined;
  if (model) {
    const control = harnessDefinitionOf(agent)?.models.control;
    const key = control?.kind === "catalogue-name" ? control.key : undefined;
    return (key ? model.names[key] : undefined) ?? model.id;
  }
  return harnessModelIdFor(agent, ref);
}

/**
 * The model a session's harness is asked for. The session's own model is a pin when it was picked
 * (`modelPinned`), else the agent's default it started with. A session through Arc's endpoint is
 * asked for none: its harness's own settings already name the model its start chose, the one its key is served on
 * (`HarnessEndpointModels.main`: its routing profile's first that an account of its list can serve, kept for its life;
 * Claude Code's `ANTHROPIC_MODEL`, Codex's `config.toml`, the others' settings), by the name that harness takes behind
 * the endpoint. Asking it for its harness's rule's model overrode that: in a live check (23 Nov 2026) Codex on a GPT-6
 * Luna profile ran its turns on GPT-6.2 Sol. Otherwise an operator route on scope `harness:<agent>` is a pin, else the
 * catalogue's recommended coding model for the harness's provider, never a hardcoded id. Nothing for a per-token
 * harness (gemini) without an operator route, so it keeps its baked default rather than silently spending. The level
 * written on a rule's chain entry (`provider/model[level]`) comes with it.
 */
function resolveHarnessModelRequest(params: { cfg: PlayerOneConfig; meta: SessionAcpMeta; sessionKey?: string }): {
  request?: HarnessModelRequest;
  thinking?: HarnessRoute["thinking"];
  /** The model `thinking` is for, when no model is asked for (a session through the endpoint runs its served one). */
  thinkingFor?: string;
  /** True when the session runs behind Arc's endpoint (`served.main` is bound). */
  servedThroughEndpoint?: boolean;
} {
  const explicit = resolveRuntimeOptionsFromMeta(params.meta).model;
  if (explicit) {
    return { request: { ref: explicit, source: params.meta.modelPinned ? "pin" : "agent-default" } };
  }
  const served = params.sessionKey ? readHarnessSessionEndpointAccess(params.sessionKey)?.models : undefined;
  if (served?.main) {
    // Its model is its settings' own; the level the operator wrote on whichever chain entry it landed on still applies.
    const ref = served.provider ? `${served.provider}/${served.main}` : served.main;
    let thinking: HarnessRoute["thinking"] = served.thinking;
    if (!thinking) {
      const profileId = served.profile ?? builtInProfileOf(params.meta.agent);
      const fromProfile = profileId
        ? resolveProfileEntryThinking(profileId, ref, { cfg: params.cfg })
        : { hasChain: false };
      thinking = fromProfile.hasChain
        ? fromProfile.thinking
        : resolveHarnessRuleThinking(params.meta.agent, ref, { cfg: params.cfg });
    }
    return {
      servedThroughEndpoint: true,
      ...(thinking ? { thinking, thinkingFor: ref } : {}),
    };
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
  failure?: HarnessModelFailure;
}): Promise<HarnessModelChoice> {
  const input = {
    harness: params.meta.agent,
    request: params.request,
    advertised: params.advertised,
    agentDefault: params.agentDefault,
    ...(params.failure ? { failure: params.failure } : {}),
    modelIdFor: (ref: string) => harnessSessionModelId(params.meta.agent, params.handle.sessionKey, ref),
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
 * Whether an own-sign-in harness's live model list looks partial (for example, a transient provider response that
 * omitted Claude models), so one fresh re-read is worth trying before refusing the pinned model.
 */
function looksLikePartialOwnModelList(params: {
  definition: HarnessDefinition;
  requested: string;
  advertised: readonly string[];
  previous?: OwnOfferedModels;
}): boolean {
  if (params.advertised.length === 0) {
    return true;
  }
  if (harnessOwnModelOf(params.definition, params.requested)) {
    return true;
  }
  if (params.previous) {
    if (params.previous.available.includes(params.requested)) {
      return true;
    }
    if (params.advertised.length < params.previous.available.length) {
      return true;
    }
  }
  return false;
}

function formatOwnSignInPinnedModelRefusal(params: {
  definition: HarnessDefinition;
  requested: string;
  advertised?: readonly string[];
}): string {
  const pinnedRef = harnessOwnModelRef(params.definition, params.requested);
  const offered = (params.advertised ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => harnessOwnModelRef(params.definition, value));
  if (offered.length === 0) {
    return `${params.definition.displayName}'s signed-in account does not offer ${pinnedRef} right now (no models were listed).`;
  }
  return `${params.definition.displayName}'s signed-in account does not offer ${pinnedRef} right now. Models offered now: ${offered.join(", ")}.`;
}

/**
 * Whether `meta` holds an explicit session-level model pin on an own-sign-in harness (Antigravity CLI), as opposed to
 * an agent row default (`harness.model`), a pre-existing unpinned chat, or an operator `harness:<agent>` route rule.
 */
function isExplicitOwnSignInPin(meta: SessionAcpMeta): boolean {
  const definition = harnessDefinitionOf(meta.agent);
  return Boolean(definition?.models.own && meta.modelPinned === true && resolveRuntimeOptionsFromMeta(meta).model);
}

/**
 * Refuses when a harness session's requested model names an account that has a `removed_accounts` record
 * (still missing from the credential store, in single-store mode) instead of falling back to the harness default.
 * One its router deleted refuses only the chat that picked it, never an agent's own saved model.
 */
export function verifyHarnessModelAccountNotRemoved(params: {
  rawModel?: string;
  sessionKey?: string;
  /** The model is the chat's own pick (`SessionAcpMeta.modelPinned`), not its agent's. */
  pickedForChat?: boolean;
  store?: AuthProfileStore;
}): void {
  const raw = params.rawModel?.trim();
  if (!raw) {
    return;
  }
  const { ref } = splitTrailingThinkingLevel(raw);
  const { model, profile } = splitTrailingAuthProfile(ref);
  const profileId = profile?.trim();
  if (!profileId) {
    return;
  }
  let store = params.store;
  if (!store) {
    try {
      store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    } catch {
      return;
    }
  }
  const record = removedAccountRecordIfSingleStore(profileId, (id) => Boolean(store.profiles?.[id]));
  if (!record || (!params.pickedForChat && !wasRemovedInArc(record))) {
    return;
  }
  const agentId = (params.sessionKey ? parseAgentSessionKey(params.sessionKey)?.agentId : undefined) ?? "this agent";
  throw new AcpRuntimeError(
    "ACP_BACKEND_UNSUPPORTED_CONTROL",
    formatRemovedHarnessModelRefusal({ agentId, model: model.trim() || raw, record }),
    { keepsSession: true },
  );
}

/**
 * Verifies an explicit pinned model on an own-sign-in harness (Antigravity CLI) against the signed-in account's live
 * model list. Opens a lazy session early only when a model is explicitly pinned; if the live list omits the pin and
 * looks partial, re-reads once on a fresh unprompted session before refusing clearly instead of silently falling back
 * to the harness's default model.
 */
export async function verifyOwnSignInPinnedModel(params: {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  sessionKey?: string;
}): Promise<{ advertised?: string[]; agentDefault?: string } | undefined> {
  const definition = harnessDefinitionOf(params.meta.agent);
  const explicit = resolveRuntimeOptionsFromMeta(params.meta).model;
  if (!definition?.models.own || params.meta.modelPinned !== true || !explicit) {
    return undefined;
  }
  const requested = harnessModelIdFor(params.meta.agent, displayHarnessModelRef(explicit) ?? explicit);
  const agentId = parseAgentSessionKey(params.sessionKey ?? params.handle.sessionKey)?.agentId;
  const previous = agentId ? lastOwnOfferedModels(agentId) : undefined;
  let live: { advertised?: string[]; agentDefault?: string };
  let readLive = false;
  if (params.runtime.readLiveModels) {
    readLive = true;
    const first = await params.runtime.readLiveModels({ handle: params.handle });
    live = {
      advertised: first.availableModels,
      ...(first.currentModel ? { agentDefault: first.currentModel } : {}),
    };
  } else {
    live = await readAdvertisedModels(params);
  }
  let advertised = (live.advertised ?? []).map((id) => id.trim()).filter(Boolean);
  if (advertised.includes(requested)) {
    return { advertised, ...(live.agentDefault ? { agentDefault: live.agentDefault } : {}) };
  }
  if (
    readLive &&
    params.runtime.readLiveModels &&
    looksLikePartialOwnModelList({ definition, requested, advertised, previous })
  ) {
    log.info("re-reading own-sign-in harness models once after partial list", {
      backend: params.handle.backend || params.meta.backend,
      sessionKey: params.sessionKey ?? params.handle.sessionKey,
      requested,
      firstCount: advertised.length,
    });
    const second = await params.runtime.readLiveModels({ handle: params.handle, refresh: true });
    live = {
      advertised: second.availableModels,
      ...(second.currentModel ? { agentDefault: second.currentModel } : {}),
    };
    advertised = (live.advertised ?? []).map((id) => id.trim()).filter(Boolean);
    if (advertised.includes(requested)) {
      return { advertised, ...(live.agentDefault ? { agentDefault: live.agentDefault } : {}) };
    }
  }
  if (readLive || advertised.length > 0) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_UNSUPPORTED_CONTROL",
      formatOwnSignInPinnedModelRefusal({ definition, requested, advertised }),
    );
  }
  return live;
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
  const { request } = resolveHarnessModelRequest({
    ...params,
    sessionKey: params.handle.sessionKey,
  });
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
  /**
   * The levels the session's model takes now, for the check its stored effort meets (`harnessTurnEffortLevels`);
   * undefined when they cannot be known. Absent: no check, as for a backend with no harness definitions.
   */
  offeredEfforts?: () => Promise<readonly string[] | undefined>;
  /** Test seam; defaults to the OS of the session's place, as its runtime says, else this host's. */
  platform?: NodeJS.Platform;
}): Promise<{ modelNotice?: string; currentModel?: string }> {
  // Linux is spelt the same by Node and by a place (`acp/harness-client/place/`), which is all that is asked of it.
  const platform = params.platform ?? params.runtime.placeOs?.({ handle: params.handle }) ?? process.platform;
  let options = resolveRuntimeOptionsFromMeta(params.meta);
  // The effort the harness runs at is the level on the rule's entry, clamped to
  // what the model can express, the same clamp every attempt applies. Absent,
  // the per-harness default below.
  const { request: modelRequest, thinking, thinkingFor, servedThroughEndpoint } = resolveHarnessModelRequest(params);
  let routedThinking: string | undefined;
  if (!options.model) {
    if (modelRequest) {
      options = { ...options, model: modelRequest.ref };
    }
    const levelFor = modelRequest?.ref ?? thinkingFor;
    if (thinking && levelFor) {
      const slash = levelFor.indexOf("/");
      routedThinking = reconcileThinkLevel({
        level: thinking,
        provider: slash > 0 ? levelFor.slice(0, slash) : undefined,
        model: slash > 0 ? levelFor.slice(slash + 1) : levelFor,
        cfg: params.cfg,
      }).level;
    }
  }
  // Capture raw model before harness-namespace translation so `@profileId` stays readable for removed-account refusal.
  const rawRequestedModel = options.model;
  // Translate the model (router/catalogue ref OR an explicit per-session id) into the
  // harness CLI's own namespace — the single source for that mapping is the curated
  // catalogue (harnessModelIdFor), never the acpx runtime.
  if (options.model) {
    const model = displayHarnessModelRef(options.model) ?? options.model;
    options = { ...options, model: harnessSessionModelId(params.meta.agent, params.sessionKey, model) };
  }
  // Controls the session did not set itself: the platform's defaults and the
  // level on the routed entry. A harness that refuses one keeps its own
  // setting and the turn runs, as with a refused routed model below; a
  // refused control the session set aborts the turn.
  let defaultedMode = false;
  const defaultedConfigKeys = new Set<string>();
  // The defaults a harness's definition names (`effort.default`, `acp.linuxDefaultMode`): Codex's effort, high,
  // the platform's resting effort for autonomous work unless the routed entry names one, and its no-inner-sandbox mode
  // on Linux, since its own sandbox (bubblewrap) cannot start in a tenant's container (lane F, 21 Nov 2026). Effort is
  // sent under its ACP category, which the backend maps to the adapter's own option id; it stays apart from the model
  // id. An explicit per-session setting always wins.
  // A stored effort meets the levels the session's model takes now: one set before its model, account or allowed models
  // changed, or by an older build or `/acp set`, is dropped, and the defaults below apply in its place, so a turn never
  // sends a level its model is not offered (security review of lane I, L-2).
  const storedEffort = normalizeText(options.backendExtras?.[HARNESS_EFFORT_CATEGORY]);
  let effortFromAgentDefault = params.meta.effortFromAgentDefault === true;
  if (storedEffort && params.offeredEfforts) {
    const offered = await params.offeredEfforts().catch(() => undefined);
    if (offered && !offered.includes(storedEffort)) {
      const { [HARNESS_EFFORT_CATEGORY]: _dropped, ...extras } = options.backendExtras ?? {};
      options = { ...options, backendExtras: extras };
      effortFromAgentDefault = false;
      log.warn(
        `evt=harness_effort_dropped session=${params.sessionKey} effort=${storedEffort} offered=${offered.join(",") || "none"}`,
      );
    }
  }
  const definition = harnessDefinitionOf(params.meta.agent);
  const harnessAcp = definition?.acp;
  // A harness on its own sign-in starts each model on that model's default (its catalogue row's, else the
  // harness's), the level its chats' picker shows (`own-chat-models.ts`). `options.model` is already its own value.
  const ownModel = definition?.models.own ? (options.model ?? params.meta.currentModel) : undefined;
  const ownValue = ownModel ? harnessModelIdFor(params.meta.agent, ownModel) : undefined;
  const effortDef = definition?.effort.via === "acp-option" ? definition.effort : undefined;
  const effortDefault =
    !definition || !effortDef
      ? undefined
      : ownValue
        ? harnessOwnModelDefaultEffort(definition, ownValue, curatedEffortDefaultOf)
        : effortDef.default;
  const routedEffort =
    effortDef &&
    routedThinking &&
    (!servedThroughEndpoint || effortDef.throughEndpoint) &&
    (effortDef.levels.length === 0 || effortDef.levels.includes(routedThinking))
      ? routedThinking
      : undefined;
  const extras = options.backendExtras ?? {};
  // Precedence: explicit user pick > landed chain entry `[level]` > agent `harness.effort` > harness default.
  const hasExplicitUserEffort =
    ["reasoning_effort", "effort"].some((key) => normalizeText(extras[key]) !== undefined) ||
    (!effortFromAgentDefault && normalizeText(extras[HARNESS_EFFORT_CATEGORY]) !== undefined);
  const seededAgentEffort = effortFromAgentDefault ? normalizeText(extras[HARNESS_EFFORT_CATEGORY]) : undefined;
  const effectiveEffort = hasExplicitUserEffort ? undefined : (routedEffort ?? seededAgentEffort ?? effortDefault);
  if (effectiveEffort) {
    options = {
      ...options,
      backendExtras: { ...extras, [HARNESS_EFFORT_CATEGORY]: effectiveEffort },
    };
    if (effectiveEffort !== seededAgentEffort) {
      defaultedConfigKeys.add(HARNESS_EFFORT_CATEGORY);
    }
  }
  if (harnessAcp?.linuxDefaultMode && !normalizeText(options.runtimeMode) && platform === "linux") {
    options = { ...options, runtimeMode: harnessAcp.linuxDefaultMode };
    defaultedMode = true;
  }
  // Checked on every turn, before the signature: an account can be removed while the session's settings stay the same.
  verifyHarnessModelAccountNotRemoved({
    rawModel: rawRequestedModel,
    sessionKey: params.sessionKey,
    pickedForChat: params.meta.modelPinned === true,
  });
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
  let modelFailure: HarnessModelFailure | undefined;
  const ownSignInPin = isExplicitOwnSignInPin(params.meta) && Boolean(options.model);
  let liveOwnAdvertised: string[] | undefined;
  if (modelRequest && options.model) {
    if (ownSignInPin) {
      const verified = await verifyOwnSignInPinnedModel({
        runtime: params.runtime,
        handle: params.handle,
        meta: params.meta,
        sessionKey: params.sessionKey,
      });
      reportedBefore = verified?.agentDefault;
      liveOwnAdvertised = verified?.advertised;
    } else {
      const { advertised, agentDefault } = await readAdvertisedModels(params);
      reportedBefore = agentDefault;
      const choice = await chooseAdvertisedHarnessModel({
        ...params,
        request: modelRequest,
        advertised,
        agentDefault,
      });
      // No model means none is sent, and the agent keeps its own default.
      options = { ...options, model: choice.model };
      if (!choice.model) {
        currentModel = reportedBefore;
      }
      if (choice.notice) {
        modelNotice = choice.notice;
        log.warn(choice.notice, {
          backend: params.handle.backend || params.meta.backend,
          sessionKey: params.sessionKey,
        });
      }
    }
  }
  const backend = params.handle.backend || params.meta.backend;
  const runtimeMode = normalizeText(options.runtimeMode);
  const configOptions = buildRuntimeConfigOptionPairs(options);
  const advertisedKeys = new Set(
    (capabilities.configOptionKeys ?? []).map((entry) => normalizeText(entry)).filter(Boolean) as string[],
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
              if (ownSignInPin && definition) {
                throw new AcpRuntimeError(
                  "ACP_BACKEND_UNSUPPORTED_CONTROL",
                  formatOwnSignInPinnedModelRefusal({
                    definition,
                    requested: value,
                    advertised: liveOwnAdvertised,
                  }),
                );
              }
              // Best-effort: the harness exposes no model control — keep its default
              // rather than failing the turn.
              log.info("harness exposes no model control; keeping its default", { backend });
              modelFailure = "not-set";
              continue;
            }
            if (defaultedConfigKeys.has(key)) {
              log.warn("harness does not advertise config option for platform default; keeping its own", {
                backend,
                key,
                value,
              });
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
              if (ownSignInPin && definition) {
                throw new AcpRuntimeError(
                  "ACP_BACKEND_UNSUPPORTED_CONTROL",
                  formatOwnSignInPinnedModelRefusal({
                    definition,
                    requested: value,
                    advertised: liveOwnAdvertised,
                  }),
                  { cause: err },
                );
              }
              // The first control also opens the session: one that did not open runs no model, so the turn fails with
              // that reason.
              if (err instanceof AcpRuntimeError && err.code === "ACP_SESSION_INIT_FAILED") {
                throw err;
              }
              // The last net: the id was advertised (or no list was stated) and
              // the harness still refused it. That must NOT fail the turn, so
              // the harness keeps its default, and the notice below says so.
              modelFailure = isRefusedControl(err) ? "refused" : "not-set";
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

  if (cached) {
    cached.appliedControlSignature = signature;
  }
  // The harness kept its own default. Sending the model may have opened the session, or opened it again, so what it
  // offers and runs is read now; what it stated before stands only where it states nothing.
  if (modelFailure && modelRequest) {
    const now = { agentDefault: reportedBefore, ...(await readAdvertisedModels(params)) };
    currentModel = now.agentDefault;
    modelNotice = (
      await chooseAdvertisedHarnessModel({ ...params, request: modelRequest, ...now, failure: modelFailure })
    ).notice;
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
