/**
 * The one write of a coding-harness chat's model and effort, for `sessions.patch` (`gateway/sessions-patch-harness-model.ts`),
 * a typed `/model` or `/think` (`auto-reply/reply/directive-handling.harness-model.ts`), and the check a new chat or a
 * `teammate` start makes before its first session exists (`chooseHarnessChatSettings`). The model goes where the ACP
 * control plane reads it (`acp.runtimeOptions.model`, as `/acp model` writes it), with the chat's pin beside it
 * (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show; the effort goes where it reads
 * that (`acp.runtimeOptions.backendExtras.thought_level`). The session's next turn sends both to the harness, and its
 * transcript draws the change's divider then (`commands/acp-turn-snapshots.ts`).
 */

import { HARNESS_EFFORT_CATEGORY, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import type { ModelInitiatedBy, SessionEntry } from "../../config/sessions/types.js";
import {
  applyModelOverrideToSessionEntry,
  applyModelRefOverrideToSessionEntry,
} from "../../sessions/model-overrides.js";
import type { AgentNotRoutablePinRefusal } from "../model-pin-approval.js";
import { harnessChatEffortRefusal, sessionEffortOf } from "./chat-efforts.js";
import { harnessChatModelRef, harnessChatModelRefusal } from "./chat-model-check.js";
import type { HarnessChatModels } from "./chat-models.js";
import { gateHarnessPin, type HarnessPinGate } from "./pin-gate.js";

/** The session's own model, where the ACP control plane reads it; none puts it back on its harness's route. */
function setSessionModel(entry: SessionEntry, ref: string | undefined, pinned?: boolean): void {
  const acp = entry.acp;
  if (!acp) {
    return;
  }
  // Who named the account in a new model is decided again at the next turn.
  const { runtimeOptions: options, modelPinned: _previousPinned, modelAccount: _previousAccount, ...meta } = acp;
  const { model: _previous, ...rest } = options ?? {};
  const runtimeOptions = ref ? { ...rest, model: ref } : rest;
  entry.acp = {
    ...meta,
    ...(Object.keys(runtimeOptions).length > 0 ? { runtimeOptions } : {}),
    ...(ref && pinned ? { modelPinned: true as const } : {}),
  };
}

/** The session's own effort, where the ACP control plane reads it; none leaves the harness on its own. */
function setSessionEffort(entry: SessionEntry, level: string | undefined, fromAgentDefault?: boolean): void {
  const acp = entry.acp;
  if (!acp) {
    return;
  }
  const { runtimeOptions: options, effortFromAgentDefault: _previousDefault, ...meta } = acp;
  const { backendExtras, ...rest } = options ?? {};
  const { [HARNESS_EFFORT_CATEGORY]: _previous, ...extras } = backendExtras ?? {};
  const nextExtras = level ? { ...extras, [HARNESS_EFFORT_CATEGORY]: level } : extras;
  const runtimeOptions = Object.keys(nextExtras).length > 0 ? { ...rest, backendExtras: nextExtras } : rest;
  entry.acp = {
    ...meta,
    ...(Object.keys(runtimeOptions).length > 0 ? { runtimeOptions } : {}),
    ...(level && fromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
  };
}

type Refused = { kind: "refused"; message: string } | { kind: "pin-refused"; refusal: AgentNotRoutablePinRefusal };

/**
 * What a change sets, checked: `ref` the model (null back to the agent's default), `effort` the level (null for none
 * of the chat's own), and `effortFromAgentDefault` when `effort` was seeded from `harness.effort` rather than picked
 * explicitly; a field left out is unchanged.
 */
export type HarnessChatChoice =
  | { kind: "chosen"; ref?: string | null; effort?: string | null; effortFromAgentDefault?: true }
  | Refused;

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
  /** Gate the model the session will run, named or its agent's default: a start's, whose model nothing else checks. */
  gateEffective?: boolean;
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
  // The model the chat runs once this change is written: the one it names, else the chat's own (set, and perhaps not
  // yet applied, so a level is never checked against the model it is leaving; security review of lane I, L-1), else
  // what its session runs now.
  const runs =
    ref === null
      ? models.agentDefault
      : (ref ?? (params.current && models.efforts?.[params.current] ? params.current : undefined));
  const modelMoves = ref !== undefined && (ref ?? models.agentDefault) !== params.current;
  let effort: string | null | undefined;
  let effortFromAgentDefault: true | undefined;
  if (typeof params.effort === "string") {
    const refusal = harnessChatEffortRefusal(models, params.effort, runs);
    if (refusal) {
      return { kind: "refused", message: refusal };
    }
    effort = params.effort;
  } else if (params.effort === null || (modelMoves && models.efforts)) {
    effort = defaultEffortFor(models, runs ?? models.running ?? models.agentDefault);
    if (effort) {
      effortFromAgentDefault = true;
    }
  }
  // An agent's choice meets the operator's rules on models kept out of automatic use (`pin-gate.ts`): the model it
  // names, or for a start (`gateEffective`) the model the session will run whether it names one or not, so a default
  // never carries a model past them (security review of lane I, M-1). Spent only now, as the choice is written.
  // A harness on its own sign-in runs on the person's own plan, never on an account of Arc's, so those rules, which keep
  // Arc's accounts from spending, have nothing to keep it from.
  const gated = harnessRunsOnOwnSignIn(models.harness)
    ? undefined
    : typeof ref === "string"
      ? ref
      : params.gateEffective
        ? models.agentDefault
        : undefined;
  if (gated && params.initiatedBy === "agent") {
    const pinRefusal = gateHarnessPin(gated, params.gate);
    if (pinRefusal) {
      return { kind: "pin-refused", refusal: pinRefusal };
    }
  }
  return {
    kind: "chosen",
    ...(ref !== undefined ? { ref } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(effortFromAgentDefault ? { effortFromAgentDefault } : {}),
  };
}

export type HarnessChatModelWrite =
  | {
      kind: "applied";
      ref?: string;
      effort?: string | null;
      modelChanged: boolean;
      effortChanged: boolean;
    }
  | Refused;

/**
 * The change written on `next` (a harness chat's row) when its checks pass (`chooseHarnessChatSettings`), or why
 * not; a refused change writes nothing.
 */
export function writeHarnessChatModel(params: {
  next: SessionEntry;
  models: HarnessChatModels;
  model?: string | null;
  /** The account a person named with the model, checked by the caller; a model without one clears the chat's. */
  account?: string;
  effort?: string | null;
  initiatedBy?: ModelInitiatedBy;
  gate?: HarnessPinGate;
}): HarnessChatModelWrite {
  const { next, models } = params;
  const beforeModel = next.acp?.runtimeOptions?.model;
  const beforeModelPinned = next.acp?.modelPinned === true;
  const beforeEffort = sessionEffortOf(next.acp);
  const beforeFromAgentDefault = next.acp?.effortFromAgentDefault === true;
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
    setSessionModel(next, models.agentDefault, false);
  } else if (choice.ref !== undefined) {
    applyModelRefOverrideToSessionEntry({
      entry: next,
      ref: choice.ref,
      ...(params.account ? { profileOverride: params.account } : {}),
      ...actor,
    });
    setSessionModel(next, choice.ref, true);
  }
  if (choice.effort !== undefined) {
    setSessionEffort(next, choice.effort ?? undefined, choice.effortFromAgentDefault);
  }
  return {
    kind: "applied",
    ...(typeof choice.ref === "string" ? { ref: choice.ref } : {}),
    ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
    modelChanged:
      next.acp?.runtimeOptions?.model !== beforeModel ||
      (beforeModelPinned !== (next.acp?.modelPinned === true) && choice.ref !== undefined),
    effortChanged:
      sessionEffortOf(next.acp) !== beforeEffort ||
      (beforeFromAgentDefault !== (next.acp?.effortFromAgentDefault === true) && choice.effort !== undefined),
  };
}
