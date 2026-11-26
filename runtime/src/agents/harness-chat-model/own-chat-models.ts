/**
 * The models a chat with a harness on its own sign-in may use (`models.own`, Antigravity CLI; Frank, 26 Nov 2026: "show
 * the models in our picker - depend on our model catalogue and then match / map to antigravity"). No endpoint or
 * account list of Arc's serves it, so its list is its own: the models its open session lists, else the ones its
 * definition knows, each read through its definition's matching (`canon/harnesses/own-models.ts`), so a model the
 * catalogue has a row for shows as that row and any other by the harness's own name. The agent's own `harness.models`
 * still narrows it. Every model bills to the person's own plan, never per use. Pure.
 */

import type { ReportedSessionModels } from "../../acp/control-plane/manager.types.js";
import {
  type HarnessDefinition,
  harnessOwnModelOf,
  harnessOwnModelRef,
  harnessOwnModelValue,
} from "../../canon/harnesses/index.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { sessionEffortOf } from "./chat-efforts.js";
import type { HarnessChatModels } from "./chat-models.js";
import { isHarnessModelRef } from "./model-ref.js";

/**
 * A model as the harness or Arc names it (its option's value, or a ref already read), as its ref; undefined for an
 * empty name or one that reads as no ref of a model id's shape.
 */
export function ownModelRefOf(definition: HarnessDefinition, name: string | undefined): string | undefined {
  const raw = name?.trim();
  if (!raw) {
    return undefined;
  }
  const ref = harnessOwnModelValue(definition, raw) !== undefined ? raw : harnessOwnModelRef(definition, raw);
  return isHarnessModelRef(ref) ? ref : undefined;
}

export function ownHarnessChatModels(params: {
  agentId: string;
  definition: HarnessDefinition;
  row: AgentHarnessRow | undefined;
  entry?: SessionEntry;
  reported?: ReportedSessionModels;
}): HarnessChatModels {
  const { definition, row, entry, reported } = params;
  const known = definition.models.own?.known ?? [];
  // The open session's list is what its sign-in offers now; before one is open, what the definition knows.
  const values = reported && reported.available.length > 0 ? reported.available : known.map((model) => model.value);
  const names: Record<string, string> = {};
  const levelsByRef: Record<string, string[]> = {};
  const runningValue = reported?.current;
  const offered: string[] = [];
  for (const value of values) {
    const ref = ownModelRefOf(definition, value);
    if (!ref || offered.includes(ref)) {
      continue;
    }
    offered.push(ref);
    const own = harnessOwnModelOf(definition, value);
    names[ref] = reported?.names?.[value] ?? own?.name ?? value;
    // The session lists the levels of the model it runs now; any other takes the levels the definition knows for it.
    const reportedLevels = value === runningValue ? reported?.efforts?.available : undefined;
    const knownLevels = own ? [...own.levels] : undefined;
    levelsByRef[ref] =
      reportedLevels && knownLevels
        ? knownLevels.filter((level) => reportedLevels.includes(level))
        : (reportedLevels ?? knownLevels ?? []);
  }
  const narrowed = row !== undefined && row.models.length > 0;
  const models = narrowed ? offered.filter((ref) => row.models.includes(ref)) : offered;
  const pinned = ownModelRefOf(definition, entry?.acp?.runtimeOptions?.model);
  const running =
    ownModelRefOf(definition, runningValue) ?? ownModelRefOf(definition, entry?.acp?.currentModel) ?? pinned;
  const agentDefault = ownModelRefOf(definition, row?.model ?? undefined);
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
    names: Object.fromEntries(models.map((ref) => [ref, names[ref] ?? ref])),
    billing: "in_your_plan",
  };
}
