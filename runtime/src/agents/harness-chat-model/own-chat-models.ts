/**
 * The models a chat with a harness on its own sign-in may use (`models.own`, Antigravity CLI; Frank, 26 Nov 2026: "show
 * the models in our picker - depend on our model catalogue and then match / map to antigravity"). No endpoint or
 * account list of Arc's serves it, so its list is its own: the models its open session lists, else the ones a session
 * of the same agent last listed (`own-offered-models.ts`), else, before any session has listed them, the ones its
 * definition knows. The definition supplies names and catalogue rows, never the list itself, once a session has listed
 * one. Each is read through its definition's matching (`canon/harnesses/own-models.ts`), so a model the
 * catalogue has a row for shows as that row (for display only: its ref stays the harness's own, `antigravity/<value>`,
 * so nothing routes it to the row's provider) and any other by the harness's own name. The agent's own `harness.models`
 * still narrows it. Every model bills to the person's own plan, never per use. Pure.
 */

import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import {
  type HarnessDefinition,
  harnessDefinitionOf,
  harnessOwnDefaultModel,
  harnessOwnModelCatalogue,
  harnessOwnModelDefaultEffort,
  harnessOwnModelNote,
  harnessOwnModelOf,
  harnessOwnModelRef,
  harnessOwnModelValue,
} from "../../canon/harnesses/index.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { sessionEffortOf } from "./chat-efforts.js";
import type { HarnessChatModels } from "./chat-models.js";
import { isHarnessModelRef } from "./model-ref.js";
import type { OwnOfferedModels } from "./own-offered-models.js";

/**
 * A model as the harness or Arc names it (its option's value, or a ref of its own already read), as its ref; undefined
 * for an empty name, any other ref (another provider's, which it does not run on), or one of no model id's shape.
 */
export function ownModelRefOf(definition: HarnessDefinition, name: string | undefined): string | undefined {
  const raw = name?.trim();
  if (!raw) {
    return undefined;
  }
  const own = harnessOwnModelValue(definition, raw) !== undefined;
  if (!own && raw.includes("/")) {
    return undefined;
  }
  const ref = own ? raw : harnessOwnModelRef(definition, raw);
  return isHarnessModelRef(ref) ? ref : undefined;
}

/**
 * The ref a chat on `harness` checks, runs and saves for `model`, at its start and at a later change. On a harness with
 * its own list, a model named another way (`anthropic/claude-opus-5-5`) is the harness's own ref
 * (`antigravity/claude-opus-5-5`) when the list has the id the session would send for it. Every other name, and every
 * other harness, keeps the name as it is.
 */
export function harnessStartModelRef(harness: string, model: string): string {
  const definition = harnessDefinitionOf(harness);
  if (!definition?.models.own || harnessOwnModelValue(definition, model) !== undefined) {
    return model;
  }
  const value = harnessModelIdFor(harness, model);
  return harnessOwnModelOf(definition, value) ? harnessOwnModelRef(definition, value) : model;
}

/**
 * The ref a session on `harness` saves for a model it was set to by name, with no list to check the name against
 * (`/acp model`). On a harness with its own list it is always the harness's own ref, for the id the session sends, so
 * no provider of Arc's serves it. Every other harness keeps the name as it is.
 */
export function harnessSavedModelRef(harness: string, model: string): string {
  const definition = harnessDefinitionOf(harness);
  return definition?.models.own ? harnessOwnModelRef(definition, harnessModelIdFor(harness, model)) : model;
}

export function ownHarnessChatModels(params: {
  agentId: string;
  definition: HarnessDefinition;
  row: AgentHarnessRow | undefined;
  entry?: SessionEntry;
  reported?: ReportedSessionModels;
  /** What a session of the same agent last listed, for a chat with no open session (`own-offered-models.ts`). */
  lastOffered?: OwnOfferedModels;
  /** The default effort of a catalogue row (`provider/model`), for the effort each model starts on. */
  catalogueDefaultEffort?: (catalogueRef: string) => string | undefined;
}): HarnessChatModels {
  const { definition, row, entry, reported } = params;
  const known = definition.models.own?.known ?? [];
  // The open session's list is what its sign-in offers now; with none open, what the agent's last session listed;
  // before any session has listed one, what the definition knows.
  const listed =
    reported && reported.available.length > 0
      ? reported
      : params.lastOffered && params.lastOffered.available.length > 0
        ? params.lastOffered
        : undefined;
  const values = listed ? listed.available : known.map((model) => model.value);
  const listedNames = listed?.names;
  const names: Record<string, string> = {};
  const levelsByRef: Record<string, string[]> = {};
  const defaultByRef: Record<string, string> = {};
  const notes: Record<string, string> = {};
  const catalogueDefault = params.catalogueDefaultEffort ?? (() => undefined);
  const runningValue = reported?.current;
  const offered: string[] = [];
  for (const value of values) {
    const ref = ownModelRefOf(definition, value);
    if (!ref || offered.includes(ref)) {
      continue;
    }
    offered.push(ref);
    const own = harnessOwnModelOf(definition, value);
    names[ref] = listedNames?.[value] ?? own?.name ?? value;
    const note = harnessOwnModelNote(definition, value);
    if (note) {
      notes[ref] = note;
    }
    // The session lists the levels of the model it runs now; any other takes the levels the definition knows for it.
    const reportedLevels = value === runningValue ? reported?.efforts?.available : undefined;
    const knownLevels = own ? [...own.levels] : undefined;
    levelsByRef[ref] =
      reportedLevels && knownLevels
        ? knownLevels.filter((level) => reportedLevels.includes(level))
        : (reportedLevels ?? knownLevels ?? []);
    // The level a pick of the model starts on: its catalogue row's default, else the harness's own (agy's high).
    const start = harnessOwnModelDefaultEffort(definition, value, catalogueDefault);
    if (start && levelsByRef[ref].includes(start)) {
      defaultByRef[ref] = start;
    }
  }
  const narrowed = row !== undefined && row.models.length > 0;
  const allowed = new Set(row?.models.map((model) => harnessStartModelRef(definition.id, model)));
  const models = narrowed ? offered.filter((ref) => allowed.has(ref)) : offered;
  const pinned = ownModelRefOf(definition, entry?.acp?.runtimeOptions?.model);
  const running =
    ownModelRefOf(definition, runningValue) ?? ownModelRefOf(definition, entry?.acp?.currentModel) ?? pinned;
  // The agent's own default, else the one a new session is set to: the first of the definition's defaults on the list.
  const agentDefault =
    ownModelRefOf(definition, row?.model ? harnessStartModelRef(definition.id, row.model) : undefined) ??
    ownModelRefOf(definition, harnessOwnDefaultModel(definition, values));
  const efforts = Object.fromEntries(models.map((ref) => [ref, levelsByRef[ref] ?? []]));
  const current = pinned ?? running ?? agentDefault;
  const effort = sessionEffortOf(entry?.acp) ?? reported?.efforts?.current;
  return {
    agentId: params.agentId,
    harness: definition.id,
    models,
    source: narrowed ? "agent" : "harness",
    ...(running ? { running } : {}),
    ...(agentDefault ? { agentDefault } : {}),
    efforts,
    effortLevels: current ? (levelsByRef[current] ?? []) : [],
    ...(effort ? { effort } : {}),
    ...(row?.effort ? { agentDefaultEffort: row.effort } : {}),
    defaultEfforts: Object.fromEntries(models.flatMap((ref) => (defaultByRef[ref] ? [[ref, defaultByRef[ref]]] : []))),
    notes: Object.fromEntries(models.flatMap((ref) => (notes[ref] ? [[ref, notes[ref]]] : []))),
    names: Object.fromEntries(models.map((ref) => [ref, names[ref] ?? ref])),
    catalogue: Object.fromEntries(
      models.flatMap((ref) => {
        const row = harnessOwnModelCatalogue(definition, ref);
        return row ? [[ref, row]] : [];
      }),
    ),
    billing: "in_your_plan",
  };
}
