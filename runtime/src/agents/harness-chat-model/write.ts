/**
 * The one write of a coding-harness chat's model and effort, for `sessions.patch` (`gateway/sessions-patch-harness-model.ts`),
 * a typed `/model` or `/think` (`auto-reply/reply/directive-handling.harness-model.ts`), and the check a new chat or a
 * `teammate` start makes before its first session exists (`chooseHarnessChatSettings`). The model goes where the ACP
 * control plane reads it (`acp.runtimeOptions.model`, as `/acp model` writes it), with the chat's pin beside it
 * (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show; the effort goes where it reads
 * that (`acp.runtimeOptions.backendExtras.thought_level`). The session's next turn sends both to the harness, and its
 * transcript draws the change's divider then (`commands/acp-turn-snapshots.ts`).
 */

import { HARNESS_EFFORT_CATEGORY } from "../../canon/harnesses/index.js";
import type { ModelInitiatedBy, SessionEntry } from "../../config/sessions/types.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import {
  type AgentNotRoutablePinRefusal,
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  spendAgentNotRoutablePinGrant,
} from "../model-pin-approval.js";
import { harnessChatEffortRefusal, sessionEffortOf } from "./chat-efforts.js";
import { harnessChatModelRef, harnessChatModelRefusal } from "./chat-model-check.js";
import type { HarnessChatModels } from "./chat-models.js";

/** The session's own model, where the ACP control plane reads it; none puts it back on its harness's route. */
function setSessionModel(entry: SessionEntry, ref: string | undefined): void {
  const acp = entry.acp;
  if (!acp) {
    return;
  }
  const { runtimeOptions: options, ...meta } = acp;
  const { model: _previous, ...rest } = options ?? {};
  const runtimeOptions = ref ? { ...rest, model: ref } : rest;
  entry.acp = Object.keys(runtimeOptions).length > 0 ? { ...meta, runtimeOptions } : meta;
}

/** The session's own effort, where the ACP control plane reads it; none leaves the harness on its own. */
function setSessionEffort(entry: SessionEntry, level: string | undefined): void {
  const acp = entry.acp;
  if (!acp) {
    return;
  }
  const { runtimeOptions: options, ...meta } = acp;
  const { backendExtras, ...rest } = options ?? {};
  const { [HARNESS_EFFORT_CATEGORY]: _previous, ...extras } = backendExtras ?? {};
  const nextExtras = level ? { ...extras, [HARNESS_EFFORT_CATEGORY]: level } : extras;
  const runtimeOptions = Object.keys(nextExtras).length > 0 ? { ...rest, backendExtras: nextExtras } : rest;
  entry.acp = Object.keys(runtimeOptions).length > 0 ? { ...meta, runtimeOptions } : meta;
}

/**
 * How an agent's change meets the operator's rules on models kept out of automatic use, as the ordinary pin writer's
 * agent arms do (`gateway/sessions-patch.ts`, `agents/model-pin-approval.ts`): a harness on Arc's account bills like
 * any Arc chat, so it is not exempt. `refusal` asks before the write; `spend` uses the operator's one yes, if one is
 * needed, as the pin is written, so no grant outlives the pin it was given for.
 */
export type HarnessPinGate = {
  refusal: (ref: { provider: string; model: string }) => AgentNotRoutablePinRefusal | null;
  spend: (ref: { provider: string; model: string }) => boolean;
};

const PIN_GATE: HarnessPinGate = {
  refusal: resolveAgentNotRoutablePinRefusal,
  spend: spendAgentNotRoutablePinGrant,
};

type Refused = { kind: "refused"; message: string } | { kind: "pin-refused"; refusal: AgentNotRoutablePinRefusal };

/**
 * What a change sets, checked: `ref` the model (null back to the agent's default), `effort` the level (null for none
 * of the chat's own); a field left out is unchanged.
 */
export type HarnessChatChoice = { kind: "chosen"; ref?: string | null; effort?: string | null } | Refused;

/** The agent's default effort for `ref`, when the model takes it; otherwise the chat has none of its own. */
function defaultEffortFor(models: HarnessChatModels, ref: string | undefined): string | null {
  const level = models.agentDefaultEffort;
  const levels = ref ? models.efforts?.[ref] : models.effortLevels;
  return level && levels?.includes(level) ? level : null;
}

/**
 * The checks of a change, before anything is written: the model against the chat's list (`harnessChatModels`), the
 * effort against the levels the chat's model takes (the new one's, when the change names one), and for an agent's
 * change (`initiatedBy: "agent"`) the operator's rules on models kept out of automatic use, whose one yes is spent
 * here, as the pin is about to be written. `model` and `effort` left out are unchanged; `null` puts the model back on
 * the agent's default, and the effort on the agent's default where that model takes it. A new model with no effort
 * named drops the chat's own for the agent's default, as an Arc chat's model swap does (operator ruling O3,
 * 2026-09-04); naming the model the chat already runs changes no effort. `current` is the chat's own model, none for a
 * chat whose session does not exist yet.
 */
export function chooseHarnessChatSettings(params: {
  models: HarnessChatModels;
  model?: string | null;
  effort?: string | null;
  current?: string;
  initiatedBy?: ModelInitiatedBy;
  gate?: HarnessPinGate;
}): HarnessChatChoice {
  const { models } = params;
  let ref: string | null | undefined;
  if (params.model === null) {
    ref = null;
  } else if (params.model !== undefined) {
    ref = harnessChatModelRef(models, params.model);
    const refusal = harnessChatModelRefusal(models, ref);
    if (refusal) {
      return { kind: "refused", message: refusal };
    }
  }
  // The model the chat runs once this change is written.
  const runs = ref === null ? models.agentDefault : (ref ?? undefined);
  const modelMoves = ref !== undefined && (ref ?? models.agentDefault) !== params.current;
  let effort: string | null | undefined;
  if (typeof params.effort === "string") {
    const refusal = harnessChatEffortRefusal(models, params.effort, runs);
    if (refusal) {
      return { kind: "refused", message: refusal };
    }
    effort = params.effort;
  } else if (params.effort === null || (modelMoves && models.efforts)) {
    effort = defaultEffortFor(models, runs ?? models.running ?? models.agentDefault);
  }
  if (typeof ref === "string" && params.initiatedBy === "agent") {
    const slash = ref.indexOf("/");
    const selection = { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
    const gate = params.gate ?? PIN_GATE;
    const pinRefusal = gate.refusal(selection);
    if (pinRefusal) {
      return { kind: "pin-refused", refusal: pinRefusal };
    }
    // Spent only now the pin is going to be written; a grant another pin spent in between refuses this one.
    if (!gate.spend(selection)) {
      return {
        kind: "pin-refused",
        refusal: { kind: "MODEL_NOT_ROUTABLE", candidate: ref, message: formatNotRoutablePinRefusal(ref) },
      };
    }
  }
  return {
    kind: "chosen",
    ...(ref !== undefined ? { ref } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

export type HarnessChatModelWrite =
  | { kind: "applied"; ref?: string; effort?: string | null; modelChanged: boolean; effortChanged: boolean }
  | Refused;

/**
 * The change written on `next` (a harness chat's row) when its checks pass (`chooseHarnessChatSettings`), or why
 * not; a refused change writes nothing.
 */
export function writeHarnessChatModel(params: {
  next: SessionEntry;
  models: HarnessChatModels;
  model?: string | null;
  effort?: string | null;
  initiatedBy?: ModelInitiatedBy;
  gate?: HarnessPinGate;
}): HarnessChatModelWrite {
  const { next, models } = params;
  const beforeModel = next.acp?.runtimeOptions?.model;
  const beforeEffort = sessionEffortOf(next.acp);
  const choice = chooseHarnessChatSettings({
    models,
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.effort !== undefined ? { effort: params.effort } : {}),
    ...(beforeModel ? { current: beforeModel } : {}),
    ...(params.initiatedBy ? { initiatedBy: params.initiatedBy } : {}),
    ...(params.gate ? { gate: params.gate } : {}),
  });
  if (choice.kind !== "chosen") {
    return choice;
  }
  const actor = params.initiatedBy ? { initiatedBy: params.initiatedBy } : {};
  if (choice.ref === null) {
    applyModelOverrideToSessionEntry({ entry: next, selection: { isDefault: true }, ...actor });
    setSessionModel(next, models.agentDefault);
  } else if (choice.ref !== undefined) {
    const slash = choice.ref.indexOf("/");
    const selection = { provider: choice.ref.slice(0, slash), model: choice.ref.slice(slash + 1) };
    applyModelOverrideToSessionEntry({ entry: next, selection, ...actor });
    setSessionModel(next, choice.ref);
  }
  if (choice.effort !== undefined) {
    setSessionEffort(next, choice.effort ?? undefined);
  }
  return {
    kind: "applied",
    ...(typeof choice.ref === "string" ? { ref: choice.ref } : {}),
    ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
    modelChanged: next.acp?.runtimeOptions?.model !== beforeModel,
    effortChanged: sessionEffortOf(next.acp) !== beforeEffort,
  };
}
