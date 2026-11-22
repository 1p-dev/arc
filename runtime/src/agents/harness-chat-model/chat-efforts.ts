/**
 * The reasoning efforts a chat with a coding harness may run at: the levels each of its models takes, for the
 * composer's picker and the check every change of its effort passes (`write.ts`), and the effort its session runs at.
 *
 * Per harness, from its definition (`canon/harnesses/<id>.ts` `effort`): a harness that takes no effort offers none.
 * One that takes it as an ACP option offers, for each model:
 * - on Arc's account, the catalogue's levels for the model (the efforts an Arc chat on it offers) that the harness's
 *   option takes, where a session through Arc's endpoint is offered the option at all;
 * - on its own login, the levels its definition lists.
 * For the model the open session runs now, only those its session lists (it lists them for that model alone).
 *
 * Every level is in the harness's own words (Claude Code's `max`, Kimi Code's `on`), which is what its option takes.
 */

import { HARNESS_EFFORT_CATEGORY, type HarnessDefinition, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { HarnessChatModels } from "./chat-models.js";

/** A level as a harness names one: one short lowercase word. */
const LEVEL_NAME = /^[a-z][a-z0-9_-]{0,23}$/u;

export function isHarnessEffortName(level: string): boolean {
  return LEVEL_NAME.test(level);
}

/** The effort a session was set to, where the ACP control plane reads it. */
export function sessionEffortOf(meta: SessionAcpMeta | undefined): string | undefined {
  const value = meta?.runtimeOptions?.backendExtras?.[HARNESS_EFFORT_CATEGORY]?.trim();
  return value || undefined;
}

export type HarnessEffortLevelsParams = {
  definition: HarnessDefinition;
  account: "arc" | "own";
  /** The chat's models, as `provider/model`. */
  refs: readonly string[];
  /** The model the open session runs now, as `provider/model`. */
  running?: string;
  /** What the open session lists for its effort option, for the model it runs now. */
  reported?: { available: string[]; current?: string };
  /** What Arc's endpoint serves the harness, each model with its catalogue effort. */
  served?: HarnessEndpointModels;
  /** The catalogue's levels for a model (`curatedEffortSpec`). */
  catalogue: (provider: string, model: string) => readonly string[] | undefined;
};

function catalogueLevels(params: HarnessEffortLevelsParams, ref: string): readonly string[] {
  const slash = ref.indexOf("/");
  if (slash <= 0) {
    return [];
  }
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  const served =
    params.served?.provider === provider ? params.served.served.find((model) => model.id === id) : undefined;
  return served?.effort?.levels ?? params.catalogue(provider, id) ?? [];
}

/** The levels one model takes in the chat. */
function levelsFor(params: HarnessEffortLevelsParams, ref: string | undefined): string[] {
  const effort = params.definition.effort;
  if (effort.via !== "acp-option") {
    return [];
  }
  const reported = ref === params.running ? params.reported : undefined;
  if (params.account === "own") {
    return reported ? [...reported.available] : [...effort.levels];
  }
  if (!effort.throughEndpoint || !ref) {
    return [];
  }
  const takes = new Set(effort.levels);
  const levels = catalogueLevels(params, ref).filter((level) => takes.has(level));
  return reported ? levels.filter((level) => reported.available.includes(level)) : levels;
}

/**
 * The levels each model takes, and those of `current` (the model the chat runs now, else its default; none known on
 * its own login means what the session lists, else the definition's). Undefined for a harness that takes no effort.
 */
export function harnessEffortLevels(
  params: HarnessEffortLevelsParams & { current?: string },
): { efforts: Record<string, string[]>; effortLevels: string[] } | undefined {
  if (params.definition.effort.via !== "acp-option") {
    return undefined;
  }
  const efforts = Object.fromEntries(params.refs.map((ref) => [ref, levelsFor(params, ref)]));
  const effortLevels =
    params.current !== undefined
      ? levelsFor(params, params.current)
      : params.account === "own"
        ? [...(params.reported?.available ?? params.definition.effort.levels)]
        : [];
  return { efforts, effortLevels };
}

/**
 * Why `level` cannot be a harness agent's default effort, or undefined when it can: its harness takes no effort, it
 * is not a level's shape, or it is not one its harness's option takes. A chat starts on it only where its model takes
 * it (`write.ts`); otherwise the harness keeps its own.
 */
export function harnessDefaultEffortRefusal(definition: HarnessDefinition, level: string): string | undefined {
  const effort = definition.effort;
  if (effort.via !== "acp-option") {
    return `${definition.displayName} takes no effort setting, so harness.effort cannot be set for it.`;
  }
  if (!isHarnessEffortName(level)) {
    return "harness.effort is one level, written as one word, such as high.";
  }
  if (effort.levels.length > 0 && !effort.levels.includes(level)) {
    return `harness.effort is one of the levels ${definition.displayName} takes: ${effort.levels.join(", ")}.`;
  }
  return undefined;
}

/**
 * Why a harness chat may not run at `level`, or undefined when it may: its harness takes no effort, the level is not
 * a level's shape, its list could not be read, or the model (`ref`, else the chat's own now) takes no such level.
 */
export function harnessChatEffortRefusal(models: HarnessChatModels, level: string, ref?: string): string | undefined {
  const definition = harnessDefinitionOf(models.harness);
  const name = definition?.displayName ?? models.harness;
  if (!models.efforts) {
    return `Effort not changed: ${name} takes no effort setting.`;
  }
  if (!isHarnessEffortName(level)) {
    return `Effort not changed: name the level as one word, as ${name}'s levels in this chat spell it.`;
  }
  if (models.source === "unreadable") {
    return `Effort not changed: the models this chat on ${name} can use cannot be read now. Try again in a moment.`;
  }
  const model = ref ?? models.running ?? models.agentDefault;
  const levels = ref ? (models.efforts[ref] ?? []) : (models.effortLevels ?? []);
  const which = model ? `${model} on ${name}` : name;
  if (levels.length === 0) {
    return `Effort not changed: ${which} takes no effort setting in this chat.`;
  }
  if (levels.includes(level)) {
    return undefined;
  }
  return `Effort not changed: ${level} is not one of the levels ${which} takes (${levels.join(", ")}).`;
}
