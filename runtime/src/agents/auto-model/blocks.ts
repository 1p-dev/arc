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
import type { AutoModelChoice } from "./candidates.js";

function contextWords(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

/** One model as a choice's option: what it is, how good, how big, what it reads, how hard it can think. */
export function choiceText(choice: AutoModelChoice): string {
  const parts = [choice.tagline ? `${choice.name}: ${choice.tagline.replace(/\.$/, "")}` : choice.name];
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
  return Object.fromEntries(choices.map((choice) => [choice.key, choiceText(choice)]));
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
    const slash = ref.indexOf("/");
    const provider = slash > 0 ? ref.slice(0, slash) : "";
    const model = (slash > 0 ? ref.slice(slash + 1) : ref).replace(/@.*$/, "");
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
  if ("auto" in use) {
    const models = use.models ?? [];
    return models.length > 0
      ? `Auto pick among ${models.map(nameOf).join(", ")}`
      : "Auto pick among every eligible model";
  }
  if ("models" in use) {
    return use.models.length > 0 ? use.models.map(nameOf).join(", then ") : "no models";
  }
  if ("list" in use) {
    const list = table.lists?.[use.list]?.models ?? [];
    return list.length > 0 ? list.map(nameOf).join(", then ") : `list ${use.list}`;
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
}): string {
  const { table, nameOf } = params;
  const rules = (table.rules ?? []).filter((rule) => rule.enabled !== false && rule.when.length > 0);
  const matched = rules.find((rule) => rule.id === params.matchedRuleId);
  const lines = [
    `Routing, the operator's preferences. Rules apply in order and the first that matches wins; this chat matches ${matched ? `the rule "${matched.when.map(predicateText).join(" and ")}"` : "the default"}.`,
    ...rules.map((rule) => `- ${rule.when.map(predicateText).join(" and ")} → ${useText(rule.use, table, nameOf)}`),
    `- default → ${table.default ? useText(table.default, table, nameOf) : "each connected provider's recommended model"}`,
  ];
  if (table.providerOrder && table.providerOrder.length > 0) {
    lines.push(`Provider order: ${table.providerOrder.join(", ")}`);
  }
  if (params.ignored.size > 0) {
    lines.push(`Ignored by the operator: ${[...params.ignored].map(nameOf).join(", ")}`);
  }
  return lines.join("\n");
}
