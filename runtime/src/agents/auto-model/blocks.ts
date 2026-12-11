/**
 * What Auto shows the decision model, as compact text: one line per model
 * (the choice's options), the accounts that serve them, and the operator's
 * routing as it stands. Each model appears once, by the short name the
 * routing text also uses, so the decision model can match a rule to a model.
 */

import { ACCOUNT_KIND_LABELS, type AccountKind } from "../../canon/account-kind.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { curatedModelGrades } from "../../catalog/curated-models.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingPredicate } from "../../config/types.model-routing.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { listRefModels } from "../routing/list-ref.js";
import type { AutoModelChoice } from "./candidates.js";

function contextWords(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

/** One model as a choice's option: what it is, how good, how big, what it reads, how hard it can think. */
/**
 * A model's line: its catalogue name without its version numbers, so Claude
 * Fable 5.1 and 5.2 are one line, and GPT-6 Sol and GPT-6.1 Sol another.
 * Catalogue names, never a person's words.
 */
function lineOf(name: string): string {
  return name
    .replace(/\d+(\.\d+)*/g, "")
    .replace(/[\s-]+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * For each model that shares its line with another on offer, where it stands
 * by release date: the newest is told it is the line's latest, an older one
 * which newer version came after it. The decision model reads this beside the
 * dates; asked to compare dates alone, it kept picking an older version whose
 * grades were in over a newer one whose grades were not (mai, 2026-11-11).
 */
export function lineNotes(choices: readonly AutoModelChoice[]): Map<string, string> {
  const lines = new Map<string, AutoModelChoice[]>();
  for (const choice of choices) {
    if (!choice.releasedAt) {
      continue;
    }
    const line = lineOf(choice.name);
    lines.set(line, [...(lines.get(line) ?? []), choice]);
  }
  const notes = new Map<string, string>();
  for (const members of lines.values()) {
    if (members.length < 2) {
      continue;
    }
    const byDate = members.toSorted((a, b) => (b.releasedAt ?? "").localeCompare(a.releasedAt ?? ""));
    const [newest, ...older] = byDate;
    notes.set(newest.key, `The newest of its line, after ${older.map((choice) => choice.name).join(" and ")}`);
    for (const choice of older) {
      notes.set(choice.key, `An older version: ${newest.name} came out after it`);
    }
  }
  return notes;
}

export function choiceText(choice: AutoModelChoice, lineNote?: string): string {
  const parts = [choice.tagline ? `${choice.name}: ${choice.tagline.replace(/\.$/, "")}` : choice.name];
  // The decision model weighs a line's versions by when they came out (choose.ts).
  if (choice.releasedAt) {
    parts.push(`Released ${choice.releasedAt}`);
  }
  if (lineNote) {
    parts.push(lineNote);
  }
  const g = choice.grades;
  const grades = (
    [
      ["overall", g?.overall],
      ["reasoning", g?.reasoning],
      ["coding", g?.coding],
      ["agent work", g?.agent],
      ["speed", g?.speed],
    ] as const
  ).flatMap(([label, value]) => (value === undefined ? [] : [`${label} ${value}`]));
  if (grades.length > 0) {
    parts.push(`Grades out of 10: ${grades.join(", ")}`);
  }
  if (choice.contextWindow) {
    parts.push(`Context ${contextWords(choice.contextWindow)} tokens`);
  }
  parts.push(choice.vision ? "Reads images" : "Text only");
  const levels = choice.effort.levels.filter((level) => level !== "off" && level !== "adaptive");
  if (levels.length > 1) {
    parts.push(`Effort ${levels[0]} to ${levels[levels.length - 1]}`);
  }
  return `${parts.join(". ")}.`;
}

/** The option ids and their text, in the order given. */
export function choiceCriteria(choices: readonly AutoModelChoice[]): Record<string, string> {
  const notes = lineNotes(choices);
  return Object.fromEntries(choices.map((choice) => [choice.key, choiceText(choice, notes.get(choice.key))]));
}

/** Each connected account's kind and the models it serves. */
export function accountsText(choices: readonly AutoModelChoice[]): string {
  const byProvider = new Map<string, { kind?: AccountKind; names: string[] }>();
  for (const choice of choices) {
    for (const row of choice.rows) {
      const entry = byProvider.get(row.provider) ?? { ...(row.kind ? { kind: row.kind } : {}), names: [] };
      if (!entry.names.includes(choice.name)) {
        entry.names.push(choice.name);
      }
      byProvider.set(row.provider, entry);
    }
  }
  const lines = [...byProvider.entries()].map(
    ([provider, { kind, names }]) =>
      `- ${provider}${kind ? `, ${ACCOUNT_KIND_LABELS[kind]}` : ""}: ${names.join(", ")}`,
  );
  return [
    "Accounts. Subscription and Included accounts cost nothing extra per token; API accounts are billed per token.",
    ...lines,
  ].join("\n");
}

/** A model's short name: the choice that holds the row, else the catalogue's name for its family, else its id. */
export function modelNamer(choices: readonly AutoModelChoice[]): (entry: string) => string {
  const names = new Map<string, string>();
  for (const choice of choices) {
    for (const row of choice.rows) {
      names.set(modelKey(row.provider, row.id), choice.name);
    }
  }
  return (entry) => {
    const { ref, thinking } = splitTrailingThinkingLevel(entry);
    const bare = splitTrailingAuthProfile(ref).model;
    const slash = bare.indexOf("/");
    const provider = slash > 0 ? bare.slice(0, slash) : "";
    const model = slash > 0 ? bare.slice(slash + 1) : bare;
    const name =
      names.get(modelKey(provider, model)) ??
      (provider ? curatedModelGrades(provider, model)?.global?.name : undefined) ??
      model;
    return thinking ? `${name} [${thinking}]` : name;
  };
}

function predicateText(predicate: RoutingPredicate): string {
  const value = Array.isArray(predicate.value) ? predicate.value.join(" or ") : predicate.value;
  return `${predicate.provider}${predicate.op === "matches" ? " matches " : "="}${value}`;
}

function useText(use: RoutingListRef, table: ModelRoutingConfig, nameOf: (entry: string) => string): string {
  const models = listRefModels(table, use);
  if ("auto" in use) {
    return models.length > 0
      ? `Auto pick among ${models.map(nameOf).join(", ")}`
      : "Auto pick among every eligible model";
  }
  if ("models" in use || "list" in use) {
    return models.length > 0 ? models.map(nameOf).join(", then ") : "no models";
  }
  if ("role" in use) {
    return `the models graded for ${use.role}${use.provider ? ` on ${use.provider}` : ""}`;
  }
  return `the ${use.need} pick`;
}

/**
 * The operator's routing as text: rules in order (first match wins), the
 * default, the provider order and the ignored models, saying which rule this
 * chat matched. Disabled rules are left out, since they never match.
 */
export function routingText(params: {
  table: ModelRoutingConfig;
  ignored: ReadonlySet<string>;
  nameOf: (entry: string) => string;
  /** The rule this chat matched, or undefined when it took the default. */
  matchedRuleId?: string;
  /** Active account pool name, when resolved. */
  poolName?: string;
  /** Effective provider order from the active pool's accountOrder (supersedes legacy table.providerOrder). */
  providerOrder?: readonly string[];
}): string {
  const { table, nameOf } = params;
  const rules = (table.rules ?? []).filter((rule) => rule.enabled !== false && rule.when.length > 0);
  const matched = rules.find((rule) => rule.id === params.matchedRuleId);
  const lines = [
    `Routing, the operator's preferences. Rules apply in order and the first that matches wins; this chat matches ${matched ? `the rule "${matched.when.map(predicateText).join(" and ")}"` : "the default"}.`,
    ...rules.map((rule) => `- ${rule.when.map(predicateText).join(" and ")} → ${useText(rule.use, table, nameOf)}`),
    `- default → ${table.default ? useText(table.default, table, nameOf) : "each connected provider's recommended model"}`,
  ];
  if (params.poolName) {
    lines.push(`Active pool: ${params.poolName}`);
  }
  const effectiveOrder =
    params.providerOrder && params.providerOrder.length > 0 ? params.providerOrder : table.providerOrder;
  if (effectiveOrder && effectiveOrder.length > 0) {
    lines.push(`Provider order: ${effectiveOrder.join(", ")}`);
  }
  if (params.ignored.size > 0) {
    lines.push(`Ignored by the operator: ${[...params.ignored].map(nameOf).join(", ")}`);
  }
  return lines.join("\n");
}
