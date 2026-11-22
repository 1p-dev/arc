/**
 * The models a chat with a coding harness may use, for the composer's model picker and the check every change of a
 * harness chat's model passes (`gateway/sessions-patch-harness-model.ts`), and the model its session runs.
 *
 * The list, in order of precedence (plan `harness-agents`, decision 21, and the lane I brief):
 * - the agent's own `harness.models`, when it names any;
 * - on Arc's own provider, the models Arc's endpoint serves the harness: those of the session's key while it holds one
 *   (its route is fixed for the session's life, so its provider is too), else those it would be served from the
 *   agent's default model's provider, or its harness's;
 * - on its own login, the models the harness reports for the open session, else the catalogue's rows of the
 *   harness's provider that it has names for (Claude Code's `opus`, `default`, `haiku`), or every row of it when it
 *   names models by their ids.
 *
 * Every model is a catalogue ref (`provider/model`), the spelling the picker, `sessions.patch` and the reply footer
 * share; `model-ref.ts` reads a harness's own names into it. The efforts each model takes are `chat-efforts.ts`'s.
 */

import { type HarnessDefinition, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { curatedEffortSpec, curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  type HarnessEndpointModels,
  type HarnessSessionEndpointAccess,
  readHarnessSessionEndpointAccess,
} from "../../seat-keys/harness-session-registry.js";
import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import { type AgentHarnessRow, getAgentHarness } from "../agent-harness/store.js";
import { harnessEffortLevels, sessionEffortOf } from "./chat-efforts.js";
import { formatHarnessModelRef, type HarnessModelRef, harnessModelRefOf, isHarnessModelRef } from "./model-ref.js";

const log = createSubsystemLogger("harness-chat-model");

/**
 * Where the list came from. `none`: nothing names one (an endpoint that serves nothing for the provider, a harness on
 * its own login that reports nothing and has no catalogue rows). `unreadable`: a read failed (the agent's row, the
 * endpoint's list), so the list is not known now. With either, no change is taken (`harnessChatModelRefusal`).
 */
export type HarnessChatModelsSource = "agent" | "arc" | "harness" | "catalogue" | "none" | "unreadable";

export type HarnessChatModels = {
  agentId: string;
  /** The harness the chat runs on. */
  harness: string;
  /** The models the chat may use, as `provider/model`, in order; empty when nothing says which. */
  models: string[];
  source: HarnessChatModelsSource;
  /** The model the session runs now, as its harness reports it, else the one it was last set to. */
  running?: string;
  /** What a chat with no model of its own runs: the agent's default model, else its harness's route. */
  agentDefault?: string;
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
};

export type HarnessChatModelsDeps = {
  row: (agentId: string) => AgentHarnessRow | undefined;
  endpointAccess: (sessionKey: string) => HarnessSessionEndpointAccess | undefined;
  /** What Arc's endpoint serves the harness, from `pinned`'s provider or its pool's (`readHarnessEndpointModels`). */
  arcModels: (params: { harness: string; cfg: PlayerOneConfig; pinned?: string }) => Promise<HarnessEndpointModels>;
  /** The providers the harness's pool serves it from (`readHarnessPoolProviders`). */
  poolProviders: (harness: string, cfg: PlayerOneConfig) => Promise<string[]>;
  /** Its routing rule's model, else the catalogue's (`resolveHarnessRoute`). */
  routeModel: (harness: string, cfg: PlayerOneConfig) => Promise<string | undefined>;
  /** What the session's open handle reports, by Arc's names (`AcpSessionManager.reportedSessionModels`). */
  reported: (sessionKey: string) => Promise<ReportedSessionModels | undefined>;
  /** The catalogue's effort levels for a model (`curatedEffortSpec`). */
  catalogueEfforts?: (provider: string, model: string) => readonly string[] | undefined;
};

const loadRuntime = async () => await import("./chat-models.runtime.js");

export const DEFAULT_HARNESS_CHAT_MODELS_DEPS: HarnessChatModelsDeps = {
  row: getAgentHarness,
  endpointAccess: readHarnessSessionEndpointAccess,
  arcModels: async (params) => await (await loadRuntime()).readHarnessEndpointModels(params),
  poolProviders: async (harness, cfg) => (await loadRuntime()).readHarnessPoolProviders(harness, cfg),
  routeModel: async (harness, cfg) => (await loadRuntime()).resolveHarnessRoute(harness, { cfg })?.model,
  reported: async (sessionKey) => await (await loadRuntime()).getAcpSessionManager().reportedSessionModels(sessionKey),
  catalogueEfforts: (provider, model) => curatedEffortSpec(provider, model)?.levels,
};

function servedRefs(served: HarnessEndpointModels): string[] {
  const provider = served.provider;
  return provider ? served.served.map((model) => `${provider}/${model.id}`) : [];
}

/**
 * The catalogue's rows of the harness's provider (the first of its providers the catalogue has rows for) that it has
 * names for, or every row of it when it names models by their ids.
 */
function catalogueRefs(harness: string, providers: readonly string[]): string[] {
  const control = harnessDefinitionOf(harness)?.models.control;
  const key = control?.kind === "catalogue-name" ? control.key : undefined;
  for (const provider of providers) {
    const rows = curatedRowsForProvider(provider);
    const named = key
      ? rows.filter((row) => Object.entries(row.harnessNames ?? {}).some(([name, value]) => name === key && value))
      : rows;
    if (named.length > 0) {
      return named.map((row) => `${provider}/${row.id}`);
    }
  }
  return [];
}

function unique(refs: readonly string[]): string[] {
  return [...new Set(refs.filter(Boolean))];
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
  params: { cfg: PlayerOneConfig; sessionKey: string; entry?: SessionEntry },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<HarnessChatModels | undefined> {
  const { cfg, sessionKey, entry } = params;
  const agentId = isAcpSessionKey(sessionKey) ? parseAgentSessionKey(sessionKey)?.agentId : undefined;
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
  const harness = row?.harness ?? entry?.acp?.agent;
  const definition = harnessDefinitionOf(harness);
  if (!harness || !definition) {
    return undefined;
  }
  if (rowUnreadable) {
    // The operator's own list may be on the row: nothing wider stands in for it.
    return { agentId, harness, models: [], source: "unreadable" };
  }
  const { refOf, providers, served, reported } = await readSessionModels({ cfg, sessionKey, definition }, deps);
  const pinned = refOf(entry?.acp?.runtimeOptions?.model);
  const running = refOf(reported?.current) ?? refOf(entry?.acp?.currentModel) ?? pinned;
  const agentDefault =
    refOf(row?.model ?? undefined) ??
    refOf(await attempt("route", harness, () => deps.routeModel(harness, cfg), undefined));

  let models: string[] = [];
  let source: HarnessChatModelsSource = "none";
  const account = row?.account === "arc" || (!row && served) ? "arc" : "own";
  let endpoint = served;
  if (row && row.models.length > 0) {
    models = unique(row.models);
    source = "agent";
  } else if (account === "arc") {
    // The session's own model's provider, else the agent's default's, picks the pool a new session would route to.
    const own = pinned ?? row?.model ?? undefined;
    const fromEndpoint =
      served ??
      (await attempt<HarnessEndpointModels | undefined>(
        "endpoint",
        harness,
        () => deps.arcModels({ harness, cfg, ...(own ? { pinned: own } : {}) }),
        undefined,
      ));
    models = fromEndpoint ? unique(servedRefs(fromEndpoint)) : [];
    source = !fromEndpoint ? "unreadable" : models.length > 0 ? "arc" : "none";
    endpoint = fromEndpoint;
  } else {
    const fromHarness = unique((reported?.available ?? []).map((name) => refOf(name) ?? ""));
    models = fromHarness.length > 0 ? fromHarness : catalogueRefs(harness, providers);
    source = fromHarness.length > 0 ? "harness" : models.length > 0 ? "catalogue" : "none";
  }
  const levels = harnessEffortLevels({
    definition,
    account,
    refs: models,
    current: running ?? agentDefault,
    ...(running ? { running } : {}),
    ...(reported?.efforts ? { reported: reported.efforts } : {}),
    ...(endpoint ? { served: endpoint } : {}),
    catalogue: deps.catalogueEfforts ?? DEFAULT_HARNESS_CHAT_MODELS_DEPS.catalogueEfforts ?? (() => undefined),
  });
  const effort = sessionEffortOf(entry?.acp) ?? reported?.efforts?.current;
  return {
    agentId,
    harness,
    models,
    source,
    ...(running ? { running } : {}),
    ...(agentDefault ? { agentDefault } : {}),
    ...(levels ? { efforts: levels.efforts, effortLevels: levels.effortLevels } : {}),
    ...(levels && effort ? { effort } : {}),
    ...(levels && row?.effort ? { agentDefaultEffort: row.effort } : {}),
  };
}

/**
 * Why a harness chat may not change to `ref`, or undefined when it may: a ref that is no `provider/model` of a model
 * id's shape and length, a chat whose list is empty or could not be read (nothing is taken on trust then, from the
 * operator or an agent: an agent may name only a model of its list), or a model outside the list.
 */
export function harnessChatModelRefusal(models: HarnessChatModels, ref: string): string | undefined {
  const name = harnessDefinitionOf(models.harness)?.displayName ?? models.harness;
  if (!isHarnessModelRef(ref)) {
    return `Model not changed: name the model as provider/model, as ${name}'s list in this chat spells it.`;
  }
  if (models.source === "unreadable") {
    return `Model not changed: the models this chat on ${name} can use cannot be read now. Try again in a moment.`;
  }
  if (models.models.length === 0) {
    return `Model not changed: this chat on ${name} has no models to choose from now.`;
  }
  if (models.models.includes(ref)) {
    return undefined;
  }
  return `Model not changed: ${ref} is not one of the models this chat on ${name} can use (${models.models.join(", ")}).`;
}

/** A bare id written for a harness chat, read as the one model of its list it names; unchanged otherwise. */
export function harnessChatModelRef(models: HarnessChatModels, raw: string): string {
  const ref = raw.trim();
  if (ref.includes("/")) {
    return ref;
  }
  const matches = models.models.filter((candidate) => candidate.slice(candidate.indexOf("/") + 1) === ref);
  return matches.length === 1 ? matches[0] : ref;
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
  const effort = definition.effort.via === "acp-option" ? (reported?.efforts?.current ?? sessionEffortOf(meta)) : undefined;
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1), ...(effort ? { effort } : {}) };
}
