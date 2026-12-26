/**
 * The confirm step for a change that sets up a model which runs as a program on this computer (`isCliProvider`:
 * claude-cli, codex-cli, or a name in `agents.defaults.cliBackends`). Such a program starts here under whatever login
 * it has, so an agent that puts one in a config setting or on a scheduled job, or adds or changes a program itself,
 * confirms it once (`facts-confirm.ts`). A change that leaves such a setting as it was, or takes one away, asks nothing.
 *
 * Asked by `site_admin`, the `gateway` tool's config writes and the `cron` tool, before anything is written.
 */

import { isDeepStrictEqual } from "node:util";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isRecord } from "../../utils.js";
import { buildModelAliasIndex, isCliProvider, resolveModelRefFromString } from "../model-selection.js";
import type { ToolCallConfirm } from "./call.js";
import { factsConfirm, type FactsConfirmVerdict } from "./facts-confirm.js";

export const PROGRAM_MODEL_CONFIRM_KIND = "models:runs-as-program";

const PROGRAMS_PATH = "agents.defaults.cliBackends";
const SHOWN_CHANGES = 6;

/** Reads a model as this config's settings mean it, and answers `provider/model` when it runs as a program. */
function programModelReader(cfg: PlayerOneConfig): (raw: unknown) => string | undefined {
  let aliasIndex: ReturnType<typeof buildModelAliasIndex> | undefined;
  try {
    aliasIndex = buildModelAliasIndex({ cfg });
  } catch {
    // A config the schema will refuse: names are read without its aliases.
  }
  return (raw) => {
    if (typeof raw !== "string" || !raw.trim()) {
      return undefined;
    }
    try {
      const ref = resolveModelRefFromString({ raw: splitTrailingThinkingLevel(raw).ref, cfg, aliasIndex })?.ref;
      return ref && isCliProvider(ref.provider, cfg) ? `${ref.provider}/${ref.model}` : undefined;
    } catch {
      return undefined;
    }
  };
}

/** Every setting under a key about models that names such a model, as `model at path`. */
function programModelSettings(config: unknown): Set<string> {
  const read = programModelReader((isRecord(config) ? config : {}) as PlayerOneConfig);
  const found = new Set<string>();
  const walk = (node: unknown, path: string, aboutModels: boolean): void => {
    // The provider catalogue describes models and picks none; the programs are compared whole.
    if (path === "models" || path === PROGRAMS_PATH) {
      return;
    }
    if (typeof node === "string") {
      const model = aboutModels ? read(node) : undefined;
      if (model) {
        found.add(`${model} at ${path}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      // By id, else the list as a whole: a new order sets nothing up.
      for (const item of node as unknown[]) {
        walk(item, `${path}[${isRecord(item) && typeof item.id === "string" ? item.id : ""}]`, aboutModels);
      }
      return;
    }
    if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        walk(value, path ? `${path}.${key}` : key, aboutModels || /model|fallbacks/iu.test(key));
      }
    }
  };
  walk(config, "", false);
  return found;
}

function programsOf(config: unknown): Record<string, unknown> {
  const agents = isRecord(config) && isRecord(config.agents) ? config.agents : {};
  const defaults = isRecord(agents.defaults) ? agents.defaults : {};
  return isRecord(defaults.cliBackends) ? defaults.cliBackends : {};
}

/** What a config write from `before` to `after` sets up, in words. A program is named, never its values. */
export function programModelConfigChanges(before: unknown, after: unknown): string[] {
  const was = programsOf(before);
  const programs = Object.entries(programsOf(after))
    .filter(([name, entry]) => !isDeepStrictEqual(was[name], entry))
    .map(([name]) => `${Object.hasOwn(was, name) ? "change" : "add"} the program ${name} (${PROGRAMS_PATH})`);
  const had = programModelSettings(before);
  const settings = [...programModelSettings(after)].filter((entry) => !had.has(entry)).map((entry) => `use ${entry}`);
  return [...programs, ...settings];
}

/** What a scheduled job's payload sets up: its model and its fallbacks. */
export function programModelJobChanges(payload: unknown, cfg: PlayerOneConfig): string[] {
  if (!isRecord(payload)) {
    return [];
  }
  const read = programModelReader(cfg);
  const fallbacks: unknown[] = Array.isArray(payload.fallbacks) ? payload.fallbacks : [];
  const models = [payload.model, ...fallbacks].map(read).filter((model) => model !== undefined);
  return [...new Set(models)].map((model) => `use ${model} for this scheduled job`);
}

/** Whether the call goes ahead: null when it sets up no such model, else the confirm step's answer. */
export function programModelConfirm(
  changes: readonly string[],
  call: { confirm: ToolCallConfirm; sessionKey: string | undefined; runId: string | null | undefined },
): FactsConfirmVerdict | null {
  if (changes.length === 0) {
    return null;
  }
  const more = changes.length - SHOWN_CHANGES;
  const shown = `${changes.slice(0, SHOWN_CHANGES).join(", and ")}${more > 0 ? `, and make ${more} more such changes` : ""}`;
  return factsConfirm({
    kind: PROGRAM_MODEL_CONFIRM_KIND,
    confirm: call.confirm,
    sessionKey: call.sessionKey ?? "",
    runId: call.runId ?? "",
    fingerprint: JSON.stringify(changes),
    facts: `${shown}. Such a model runs as a program on this computer, with the login it has there`,
    summary: shown,
    intent: "set this up",
    why: "you are setting up a model that runs as a program",
    factsChanged: "what the call would set up is not what it was when that token was issued",
    data: { changes: [...changes] },
  });
}
