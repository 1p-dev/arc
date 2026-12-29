/**
 * The models a chat with a coding harness may use, for the composer's model picker and the check every change of a
 * harness chat's model passes (`gateway/sessions-patch-harness-model.ts`), and the model its session runs.
 *
 * The list, in order of precedence (plan `harness-agents`, decision 21, and the lane I brief):
 * - the agent's own `harness.models`, when it names any;
 * - the models Arc's endpoint serves the harness: those of the session's key while it holds one (its route is fixed
 *   for the session's life, so its providers are too), else those it would be served from its agent's default model,
 *   or its agent's routing profile (`gateway/harness-pool/served-models.ts`). Every harness runs through Arc's
 *   endpoint: its own login is gone (Frank, 22 Nov 2026).
 * A harness on its own sign-in (Antigravity CLI, the one waiver of that rule) is the exception: its models are its own
 * session's, read through its definition's matching to the catalogue (`own-chat-models.ts`).
 *
 * Every model is a catalogue ref (`provider/model`), the spelling the picker, `sessions.patch` and the reply footer
 * share; `model-ref.ts` reads a harness's own names into it. The efforts each model takes are `chat-efforts.ts`'s, and
 * the check a change of model passes is `chat-model-check.ts`'s.
 */

import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import { reconcileThinkLevel } from "../../auto-reply/thinking.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { type HarnessDefinition, harnessDefinitionOf, type HarnessId } from "../../canon/harnesses/index.js";
import { curatedEffortDefaultOf } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  type HarnessEndpointModels,
  type HarnessSessionEndpointAccess,
  readHarnessSessionEndpointAccess,
} from "../../seat-keys/harness-session-registry.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { type AgentHarnessRow, getAgentHarness } from "../agent-harness/store.js";
import { normalizeProviderId } from "../provider-id.js";
import { resolveEffectiveEffortSpec } from "../providers/delegated-effort.js";
import { harnessEffortLevels, sessionEffortOf } from "./chat-efforts.js";
import { formatHarnessModelRef, type HarnessModelRef, harnessModelRefOf } from "./model-ref.js";
import { ownHarnessChatModels, ownModelRefOf } from "./own-chat-models.js";
import { lastOwnOfferedModels, type OwnOfferedModels } from "./own-offered-models.js";

const log = createSubsystemLogger("harness-chat-model");

/**
 * Where the list came from. `harness`: a harness on its own sign-in, whose models are its own session's
 * (`own-chat-models.ts`). `none`: nothing names one (an endpoint that serves nothing for the session's profile). `unreadable`: a read failed (the agent's row, the
 * endpoint's list), so the list is not known now. With either, no change is taken (`harnessChatModelRefusal`).
 */
export type HarnessChatModelsSource = "agent" | "arc" | "harness" | "none" | "unreadable";

export type HarnessChatModels = {
  agentId: string;
  /** The harness the chat runs on. */
  harness: string;
  /** The models the chat may use, as `provider/model`, in order; empty when nothing says which. */
  models: string[];
  source: HarnessChatModelsSource;
  /** The model the session runs now, as its harness reports it, else the one it was last set to. */
  running?: string;
  /** What a chat with no model of its own runs: the agent's default model, else its routing profile's. */
  agentDefault?: string;
  /**
   * The open chat's harness runs one model for the session's life (its definition's `models.switchMidSession`), so
   * `models` is that model alone and a change to another is refused saying so; a new chat picks from the whole list.
   */
  modelFixed?: true;
  /**
   * The effort levels each model of `models` takes in this chat, in the harness's own words; none for a model that
   * takes no effort. Absent for a harness that takes no effort at all.
   */
  efforts?: Record<string, string[]>;
  /** The levels the chat's model takes now: the one it runs, else its default. Absent with `efforts`. */
  effortLevels?: string[];
  /** The effort the chat runs at from its next turn: its own, else the one its session reports it runs at. */
  effort?: string;
  /** What a chat with no effort of its own starts on, where its model takes it: the agent's default effort. */
  agentDefaultEffort?: string;
  /**
   * The level each model starts on where neither the chat nor the agent names one: for a harness on its own sign-in,
   * its catalogue row's default, else its harness's own (`harnessOwnModelDefaultEffort`); for an endpoint-routed
   * harness, its definition's `effort.default` where the model takes it. It is also what the session runs the model at
   * then (`manager.runtime-controls.ts`).
   */
  defaultEfforts?: Record<string, string>;
  /** One plain line its picker shows for a model, where its harness says one (`harnessOwnModelNote`). */
  notes?: Record<string, string>;
  /** The harness's own name for each model of `models`, for one the catalogue has no row for: a harness on its own sign-in. */
  names?: Record<string, string>;
  /**
   * The catalogue row each model of `models` is shown as, where its harness matches it to one: display only (name,
   * grades, badges), never a model to route to.
   */
  catalogue?: Record<string, string>;
  /** How every model of `models` bills, where the harness says it for all of them: its own sign-in's plan. */
  billing?: BillingPhrase;
  /**
   * The account a routing profile entry puts first (`model@account`) for each model ref (`provider/model`), matching
   * `entriesOfKey` (`gateway/harness-pool/session-serving.ts`) and `entryHoldOf` (`gateway/harness-pool/entry-account.ts`).
   * Omitted for models whose leading entry names no account and when no entry names one.
   */
  entryAccounts?: Record<string, string>;
  /**
   * True when the chat follows routing (no chat model pin and no agent default model) and the endpoint/routing read
   * failed, so neither the route's effort level nor its named entry accounts could be known.
   */
  routeUnreadable?: true;
};

export type HarnessChatModelsDeps = {
  row: (agentId: string) => AgentHarnessRow | undefined;
  endpointAccess: (sessionKey: string) => HarnessSessionEndpointAccess | undefined;
  /** What Arc's endpoint serves the harness, for `pinned`, else its agent's profile (`readHarnessEndpointModels`). */
  arcModels: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    pinned?: string;
    profile?: string;
    poolScope?: HarnessPoolScope;
  }) => Promise<HarnessEndpointModels>;
  /** The providers the harness's pool serves it from (`readHarnessPoolProviders`). */
  poolProviders: (harness: string, cfg: PlayerOneConfig) => Promise<string[]>;
  /** Its routing rule's model, else the catalogue's (`resolveHarnessRoute`). */
  routeModel: (harness: string, cfg: PlayerOneConfig) => Promise<string | undefined>;
  /** What the session's open handle reports, by Arc's names (`AcpSessionManager.reportedSessionModels`). */
  reported: (sessionKey: string) => Promise<ReportedSessionModels | undefined>;
  /**
   * For a harness on its own sign-in: what a session of the agent last listed (`lastOwnOfferedModels`). Absent: no
   * list but the open session's and the definition's.
   */
  lastOffered?: (agentId: string) => OwnOfferedModels | undefined;
  /** The effective catalogue effort levels for a model (`resolveEffectiveEffortSpec`). */
  catalogueEfforts?: (provider: string, model: string, cfg?: PlayerOneConfig) => readonly string[] | undefined;
  /** The catalogue's default effort for a `provider/model` ref (`curatedEffortDefaultOf`). */
  catalogueDefaultEffort?: (ref: string) => string | undefined;
  /** Fits a routed thinking level to what the model supports (`reconcileThinkLevel`). */
  reconcileThinking?: typeof reconcileThinkLevel;
};

const loadRuntime = async () => await import("./chat-models.runtime.js");

export const DEFAULT_HARNESS_CHAT_MODELS_DEPS: HarnessChatModelsDeps = {
  row: getAgentHarness,
  endpointAccess: readHarnessSessionEndpointAccess,
  arcModels: async (params) => await (await loadRuntime()).readHarnessEndpointModels(params),
  poolProviders: async (harness, cfg) => (await loadRuntime()).readHarnessPoolProviders(harness, cfg),
  routeModel: async (harness, cfg) => (await loadRuntime()).resolveHarnessRoute(harness, { cfg })?.model,
  reported: async (sessionKey) => await (await loadRuntime()).getAcpSessionManager().reportedSessionModels(sessionKey),
  lastOffered: lastOwnOfferedModels,
  catalogueEfforts: (provider, model, cfg) =>
    resolveEffectiveEffortSpec({ provider, modelId: model, ...(cfg !== undefined ? { cfg } : {}) })?.levels,
  catalogueDefaultEffort: curatedEffortDefaultOf,
  reconcileThinking: reconcileThinkLevel,
};

/** The served models as `provider/model`, each by its own provider (a profile may span several). */
function servedRefs(served: HarnessEndpointModels): string[] {
  return served.served.flatMap((model) => {
    const provider = model.provider ?? served.provider;
    return provider ? [`${provider}/${model.id}`] : [];
  });
}

function unique(refs: readonly string[]): string[] {
  return [...new Set(refs.filter(Boolean))];
}

function normalizeModelRef(value: string): string {
  const at = value.indexOf("/");
  return at > 0 ? `${normalizeProviderId(value.slice(0, at))}/${value.slice(at + 1)}` : value;
}

/**
 * Mirrors `keepBinding` (`acp/control-plane/harness-endpoint.ts:606-614`) for a session holding an endpoint key:
 * an edit of the routing entry the session is on counts from the next turn, while removing that entry from the
 * profile keeps the session's bound entries; a chat on a model of its own (`ownModel`) is held to no routing entry.
 */
function keepEntryAccounts(
  fresh: HarnessEndpointModels,
  bound: HarnessEndpointModels,
  ownModel: boolean,
): HarnessEndpointModels["entryAccounts"] {
  if (ownModel) {
    return undefined;
  }
  const freshEntries = fresh.entryAccounts;
  const boundModel = bound.provider && bound.main ? normalizeModelRef(`${bound.provider}/${bound.main}`) : undefined;
  const onEntry =
    boundModel !== undefined && freshEntries?.some(({ model }) => normalizeModelRef(model) === boundModel) === true;
  const had = (entry: { model: string; profileId?: string }) =>
    bound.entryAccounts?.some(
      ({ model, profileId }) =>
        normalizeModelRef(model) === normalizeModelRef(entry.model) && profileId === entry.profileId,
    );
  return (onEntry ? freshEntries : (bound.entryAccounts ?? freshEntries))
    ?.filter((entry) => !entry.removed || had(entry))
    .map(({ model, profileId }) => ({ model, ...(profileId ? { profileId } : {}) }));
}

/**
 * The account a routing entry puts first for `ref` (`provider/model`), matching `entriesOfKey`
 * (`gateway/harness-pool/session-serving.ts`) and `entryHoldOf` (`gateway/harness-pool/entry-account.ts`).
 * Undefined when the profile names no account for it or `profilePins` governs that provider instead (`pool.ts:492`).
 */
function entryAccountOfEndpoint(endpoint: HarnessEndpointModels, ref: string): string | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || !endpoint.entryAccounts?.length) {
    return undefined;
  }
  const provider = normalizeProviderId(ref.slice(0, slash));
  if (endpoint.profilePins?.[provider]?.length) {
    return undefined;
  }
  const entries = endpoint.entryAccounts
    .map((entry) => ({ ...entry, model: normalizeModelRef(entry.model) }))
    .filter((entry) => entry.model.startsWith(`${provider}/`)); // path-comparison-allow: provider/model ref prefix, not a filesystem path
  if (entries.length === 0) {
    return undefined;
  }
  const of = (model: string | undefined) => (model ? entries.filter((entry) => entry.model === model) : []);
  const asked = of(`${provider}/${ref.slice(slash + 1)}`);
  if (asked[0]?.profileId) {
    return asked[0].profileId;
  }
  const ownModel =
    endpoint.provider && endpoint.main ? normalizeModelRef(`${endpoint.provider}/${endpoint.main}`) : undefined;
  const own = of(ownModel);
  const chosen = own.length > 0 ? own : asked.length > 0 ? asked : of(entries[0]?.model);
  return chosen[0]?.profileId || undefined;
}

/** A read that cannot be made is logged and answered by `fallback`: the picker shows less, never fails. */
async function attempt<T>(what: string, harness: string, read: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    log.warn(`evt=harness_chat_models_unreadable what=${what} harness=${harness} error=${String(error)}`);
    return fallback;
  }
}

/** How a session's model names read as catalogue refs, and what its open handle reports. */
async function readSessionModels(
  params: { cfg: PlayerOneConfig; sessionKey: string; definition: HarnessDefinition },
  deps: HarnessChatModelsDeps,
): Promise<{
  refOf: (name: string | undefined) => string | undefined;
  providers: string[];
  served?: HarnessEndpointModels;
  reported?: ReportedSessionModels;
}> {
  const { cfg, sessionKey, definition } = params;
  const harness = definition.id;
  if (definition.models.own) {
    // A harness on its own sign-in has no endpoint and no account list: its names read through its own list.
    const reported = await attempt("reported", harness, () => deps.reported(sessionKey), undefined);
    return { refOf: (name) => ownModelRefOf(definition, name), providers: [], ...(reported ? { reported } : {}) };
  }
  const providers = unique([
    ...(await attempt("providers", harness, () => deps.poolProviders(harness, cfg), [])),
    ...(definition.provider ? [definition.provider] : []),
  ]);
  const served = deps.endpointAccess(sessionKey)?.models;
  const reported = await attempt("reported", harness, () => deps.reported(sessionKey), undefined);
  const refOf = (name: string | undefined) => {
    const ref = harnessModelRefOf({ definition, name, ...(served ? { served } : {}), providers });
    return ref ? formatHarnessModelRef(ref) : undefined;
  };
  return { refOf, providers, ...(served ? { served } : {}), ...(reported ? { reported } : {}) };
}

/**
 * The chat's models, or undefined for a chat that runs on no harness. `entry` is the chat's session row, absent for
 * a new chat. Never throws: a list it cannot read is empty, with `source` `unreadable`, and a failed read of the agent's
 * row never falls through to a wider list than the operator's own `harness.models`.
 */
export async function harnessChatModels(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    entry?: SessionEntry;
    harness?: HarnessId;
    /** For a chat not made yet: the pool it will be on, where its key alone doesn't say. */
    poolScope?: HarnessPoolScope;
  },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<HarnessChatModels | undefined> {
  const { cfg, sessionKey, entry } = params;
  const storedTarget = entry ? readSessionTarget({ sessionKey, entry }) : undefined;
  const recordedHarness =
    storedTarget?.status === "valid" && storedTarget.target.kind === "harness"
      ? storedTarget.target.harness
      : undefined;
  const isHarnessChatKey =
    isAcpSessionKey(sessionKey) || Boolean(params.harness) || Boolean(entry?.acp) || Boolean(recordedHarness);
  const agentId = isHarnessChatKey ? parseAgentSessionKey(sessionKey)?.agentId : undefined;
  if (!agentId) {
    return undefined;
  }
  let row: AgentHarnessRow | undefined;
  let rowUnreadable = false;
  try {
    row = deps.row(agentId);
  } catch (error) {
    rowUnreadable = true;
    log.warn(`evt=harness_chat_models_unreadable what=row agent=${agentId} error=${String(error)}`);
  }
  const harness = recordedHarness ?? params.harness ?? row?.harness ?? entry?.acp?.agent;
  const definition = harnessDefinitionOf(harness);
  if (!harness || !definition) {
    return undefined;
  }
  if (rowUnreadable) {
    // The operator's own list may be on the row: nothing wider stands in for it.
    return { agentId, harness, models: [], source: "unreadable" };
  }
  const { refOf, providers, served, reported } = await readSessionModels({ cfg, sessionKey, definition }, deps);
  if (definition.models.own) {
    const lastOffered = deps.lastOffered?.(agentId);
    return ownHarnessChatModels({
      agentId,
      definition,
      row,
      ...(entry ? { entry } : {}),
      ...(reported ? { reported } : {}),
      ...(lastOffered ? { lastOffered } : {}),
      catalogueDefaultEffort: deps.catalogueDefaultEffort ?? curatedEffortDefaultOf,
    });
  }
  const pinned = refOf(entry?.acp?.runtimeOptions?.model);
  const mainAlias = definition.endpoint?.slots?.mainAlias;
  const needsMainAlias =
    !served &&
    mainAlias !== undefined &&
    (reported?.current?.trim() === mainAlias || entry?.acp?.currentModel?.trim() === mainAlias);

  // The session's own model, else the agent's default, else its routing profile, picks what a new session is served.
  // The endpoint is asked only when the answer needs it: an agent that names its models and its default needs nothing
  // of it, so a page or a picker reading it costs no read of the accounts.
  const own = pinned ?? row?.model ?? undefined;
  const listed = row !== undefined && row.models.length > 0;
  const needsEndpoint = !listed || !row?.model || needsMainAlias;
  const readEndpoint = async (profile: string | undefined) =>
    await attempt<HarnessEndpointModels | undefined>(
      "endpoint",
      harness,
      () =>
        deps.arcModels({
          harness,
          cfg,
          sessionKey,
          ...(own ? { pinned: own } : {}),
          ...(profile ? { profile } : {}),
          ...(params.poolScope ? { poolScope: params.poolScope } : {}),
        }),
      undefined,
    );
  const endpoint = served ?? (!needsEndpoint ? undefined : await readEndpoint(row?.routingProfile ?? undefined));
  // Even while the session holds an endpoint key (`served`), the next turn refreshes `entryAccounts` through
  // `keepBinding` (`acp/control-plane/harness-endpoint.ts:606-614`), so an edit to the routing entry counts from the
  // next message; a chat pinned to its own model (`own`) drops routing entries.
  const freshForEntries =
    served && !own ? await readEndpoint(served.profile ?? row?.routingProfile ?? undefined) : undefined;
  const entryEndpoint = served
    ? own
      ? { ...served, entryAccounts: undefined }
      : freshForEntries
        ? {
            ...served,
            profilePins: freshForEntries.profilePins,
            entryAccounts: keepEntryAccounts(freshForEntries, served, false),
          }
        : undefined
    : endpoint;
  // Without an in-memory seat key (`served`), the harness's main slot alias (Claude Code's `default`) still runs
  // `endpoint.main` on the next turn (`harness-endpoint.ts` `routeHarnessSession` -> `claudeCodeModelEnvironment`).
  const refWithEndpoint = (name: string | undefined) => {
    if (served || !endpoint) {
      return refOf(name);
    }
    const ref = harnessModelRefOf({ definition, name, served: endpoint, providers });
    return ref ? formatHarnessModelRef(ref) : undefined;
  };
  const running = refWithEndpoint(reported?.current) ?? refWithEndpoint(entry?.acp?.currentModel) ?? pinned;
  const profileMain = endpoint?.main && endpoint.provider ? `${endpoint.provider}/${endpoint.main}` : undefined;
  // With no model of the chat's own, what the endpoint chose is what a chat runs: its harness is set to nothing else
  // (`manager.runtime-controls.ts`), and a built-in profile may fall past its rule's model to one its accounts serve.
  const agentDefault =
    refOf(row?.model ?? undefined) ??
    (!pinned || row?.routingProfile ? profileMain : undefined) ??
    refOf(await attempt("route", harness, () => deps.routeModel(harness, cfg), undefined)) ??
    profileMain;

  let models: string[] = [];
  let source: HarnessChatModelsSource = "none";
  if (row && row.models.length > 0) {
    models = unique(row.models);
    source = "agent";
  } else {
    models = endpoint ? unique(servedRefs(endpoint)) : [];
    source = !endpoint ? "unreadable" : models.length > 0 ? "arc" : "none";
  }
  // A harness that keeps its model for a session offers an open chat only the model it runs (lane M, 22 Nov: GitHub
  // Copilot CLI on Arc's accounts, whose pick fell back cleanly and did nothing); a new chat keeps the whole list.
  const modelFixed = definition.models.switchMidSession === false && entry?.acp !== undefined;
  if (modelFixed) {
    const runs = running ?? agentDefault;
    models = runs && source !== "unreadable" ? [runs] : [];
  }
  const currentModel = pinned ?? running ?? agentDefault;
  const levels = harnessEffortLevels({
    definition,
    refs: models,
    // The chat's own model first: the one its next turn sends, which a level is checked against (review L-1).
    current: currentModel,
    ...(running ? { running } : {}),
    ...(reported?.efforts ? { reported: reported.efforts } : {}),
    ...(endpoint ? { served: endpoint } : {}),
    catalogue: (provider, model) =>
      (deps.catalogueEfforts ?? DEFAULT_HARNESS_CHAT_MODELS_DEPS.catalogueEfforts)?.(provider, model, cfg),
  });
  const rawSessionEffort = sessionEffortOf(entry?.acp);
  // Matches `manager.runtime-controls.ts` precedence and fitting (`reconcileThinkLevel` at line 444): explicit pick >
  // live report / fitted landed chain `[level]` > seeded agent default > harness definition default (`defaultEfforts`).
  // Landed `[level]` applies only without an explicit model pin (`resolveHarnessModelRequest`).
  const levelFor = profileMain ?? currentModel;
  const fittedRouteThinking = (() => {
    if (
      entry?.acp?.runtimeOptions?.model ||
      row?.model ||
      definition.effort.via !== "acp-option" ||
      !definition.effort.throughEndpoint ||
      !endpoint?.thinking ||
      !levelFor
    ) {
      return undefined;
    }
    const slash = levelFor.indexOf("/");
    const reconcile =
      deps.reconcileThinking ?? DEFAULT_HARNESS_CHAT_MODELS_DEPS.reconcileThinking ?? reconcileThinkLevel;
    return reconcile({
      level: endpoint.thinking,
      provider: slash > 0 ? levelFor.slice(0, slash) : undefined,
      model: slash > 0 ? levelFor.slice(slash + 1) : levelFor,
      cfg,
    }).level;
  })();
  const routedEffort =
    fittedRouteThinking && levels?.effortLevels.includes(fittedRouteThinking) ? fittedRouteThinking : undefined;
  const routeUnreadable =
    !entry?.acp?.runtimeOptions?.model && !row?.model && (served ? !freshForEntries : needsEndpoint && !endpoint);
  const explicitSessionEffort = entry?.acp?.effortFromAgentDefault ? undefined : rawSessionEffort;
  const seededAgentEffort = entry?.acp?.effortFromAgentDefault ? rawSessionEffort : undefined;
  const effort = explicitSessionEffort ?? reported?.efforts?.current ?? routedEffort ?? seededAgentEffort;
  const harnessDefaultEffort =
    definition.effort.via === "acp-option" && definition.effort.throughEndpoint ? definition.effort.default : undefined;
  const defaultEfforts =
    levels && harnessDefaultEffort
      ? Object.fromEntries(
          [
            ...Object.entries(levels.efforts).filter(([, offered]) => offered.includes(harnessDefaultEffort)),
            ...(currentModel && !(currentModel in levels.efforts) && levels.effortLevels.includes(harnessDefaultEffort)
              ? [[currentModel, levels.effortLevels] as const]
              : []),
          ].map(([ref]) => [ref, harnessDefaultEffort]),
        )
      : undefined;
  const entryAccounts = entryEndpoint?.entryAccounts?.length
    ? Object.fromEntries(
        unique([
          ...models,
          ...(running ? [running] : []),
          ...(agentDefault ? [agentDefault] : []),
          ...(currentModel ? [currentModel] : []),
          ...entryEndpoint.entryAccounts.map((entry) => entry.model),
        ]).flatMap((ref) => {
          const account = entryAccountOfEndpoint(entryEndpoint, ref);
          return account ? ([[ref, account]] as const) : [];
        }),
      )
    : undefined;
  return {
    agentId,
    harness,
    models,
    source,
    ...(running ? { running } : {}),
    ...(agentDefault ? { agentDefault } : {}),
    ...(modelFixed ? { modelFixed: true as const } : {}),
    ...(levels ? { efforts: levels.efforts, effortLevels: levels.effortLevels } : {}),
    ...(levels && effort ? { effort } : {}),
    ...(levels && row?.effort ? { agentDefaultEffort: row.effort } : {}),
    ...(defaultEfforts && Object.keys(defaultEfforts).length > 0 ? { defaultEfforts } : {}),
    ...(entryAccounts && Object.keys(entryAccounts).length > 0 ? { entryAccounts } : {}),
    ...(routeUnreadable ? { routeUnreadable: true as const } : {}),
  };
}

/**
 * The model and provider a harness turn ran on, for its reply's row in the transcript: the one the session's harness
 * reports now (the model the client set it to, or the one it said it runs), else the one recorded as current when the
 * turn's controls were applied, else the one the session was set to. Undefined when none is known. With it, the
 * effort the turn ran at, by the same order (its harness's report, else the session's setting), for the chat's
 * divider (`commands/acp-turn-snapshots.ts`).
 */
export async function harnessTurnModel(
  params: { cfg: PlayerOneConfig; sessionKey: string; meta: SessionAcpMeta | undefined },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<(HarnessModelRef & { effort?: string }) | undefined> {
  const { meta } = params;
  const definition = harnessDefinitionOf(meta?.agent);
  if (!meta || !definition) {
    return undefined;
  }
  const { refOf, reported } = await readSessionModels(
    { cfg: params.cfg, sessionKey: params.sessionKey, definition },
    deps,
  );
  const ref = refOf(reported?.current) ?? refOf(meta.currentModel) ?? refOf(meta.runtimeOptions?.model);
  const slash = ref?.indexOf("/") ?? -1;
  if (!ref || slash <= 0) {
    return undefined;
  }
  const effort =
    definition.effort.via === "acp-option" ? (reported?.efforts?.current ?? sessionEffortOf(meta)) : undefined;
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1), ...(effort ? { effort } : {}) };
}
