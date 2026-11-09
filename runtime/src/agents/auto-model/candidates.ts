/**
 * The models Auto may choose for a chat, one per model rather than one per
 * provider (private-repo 1p/tasks/auto-model-tool.md).
 *
 * The catalogue's families say which rows are the same model, so Claude Opus
 * 5.5 is one choice whether a subscription, Anthropic's API or a gateway
 * serves it. Each choice keeps its rows in the order the chat would take
 * them: the operator's provider order first, then a row whose account costs
 * nothing per token, then the order the providers are connected in. The first
 * row is the one Auto pins when the choice wins.
 */

import type { AccountKind } from "../../canon/account-kind.js";
import type { EffortSpec, GlobalGrades } from "../../catalog/curated-models.js";
import { type AutoModelRow, curatedAutoModelRows } from "../../catalog/curated-models.js";
import { modelKey } from "../model-key.js";

/** One row that can serve a choice, and the kind of account behind its provider. */
export interface AutoServingRow {
  provider: string;
  id: string;
  kind?: AccountKind;
}

/** One model Auto may choose, as the decision model is shown it. */
export interface AutoModelChoice {
  /** The option id: the model's family, or `provider/id` for a row with none. */
  key: string;
  name: string;
  tagline?: string;
  grades: GlobalGrades | null;
  /** The first row's, since that is the row a win pins. */
  contextWindow?: number;
  vision: boolean;
  effort: EffortSpec;
  /** Never empty; the first is the row a win pins. */
  rows: AutoServingRow[];
}

export interface AutoCandidateParams {
  /** The providers this instance can dispatch to, in the order they are connected. */
  providers: readonly string[];
  /** The operator's provider order from the routing table, when set. */
  providerOrder?: readonly string[];
  /** Model keys the operator ignored; automatic choice never takes one. */
  ignored: ReadonlySet<string>;
  /** An Auto pick's listed model keys: only these rows are offered. Absent or empty: every eligible row. */
  only?: ReadonlySet<string>;
  kindOf: (provider: string) => AccountKind | undefined;
  /** The catalogue's rows for a provider; tests hand in their own. */
  rowsOf?: (provider: string) => readonly AutoModelRow[];
}

/** Where a provider stands: the operator's order first, then plan accounts, then connection order. */
function providerRank(params: AutoCandidateParams): (provider: string) => [number, number, number] {
  const ordered = params.providerOrder ?? [];
  return (provider) => {
    const listed = ordered.indexOf(provider);
    const kind = params.kindOf(provider);
    const costsPerToken = kind === undefined || kind === "api" ? 1 : 0;
    return [listed === -1 ? ordered.length : listed, costsPerToken, params.providers.indexOf(provider)];
  };
}

function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

/** The models Auto may choose, best-placed provider first. Empty when nothing is eligible. */
export function autoModelChoices(params: AutoCandidateParams): AutoModelChoice[] {
  const rowsOf = params.rowsOf ?? curatedAutoModelRows;
  const rank = providerRank(params);
  const providers = [...new Set(params.providers)].toSorted((a, b) => compareRanks(rank(a), rank(b)));
  const byKey = new Map<string, AutoModelRow[]>();
  for (const provider of providers) {
    for (const row of rowsOf(provider)) {
      const key = modelKey(row.provider, row.id);
      if (params.ignored.has(key) || (params.only && params.only.size > 0 && !params.only.has(key))) {
        continue;
      }
      const choiceKey = row.family ?? key;
      const rows = byKey.get(choiceKey);
      if (rows) {
        rows.push(row);
      } else {
        byKey.set(choiceKey, [row]);
      }
    }
  }
  return [...byKey.entries()].map(([key, rows]): AutoModelChoice => {
    const first = rows[0];
    const grades = rows.map((row) => row.grades.global).find((global) => global !== null) ?? null;
    // The maker's own row describes the model best; any row with a tagline will do otherwise.
    const reference = grades?.reference
      ? rows.find((row) => modelKey(row.provider, row.id) === grades.reference)
      : undefined;
    const tagline = reference?.tagline ?? rows.find((row) => row.tagline)?.tagline;
    return {
      key,
      name: grades?.name ?? first.name,
      ...(tagline ? { tagline } : {}),
      grades,
      ...(first.contextWindow ? { contextWindow: first.contextWindow } : {}),
      vision: first.vision,
      effort: first.effort,
      rows: rows.map((row) => {
        const kind = params.kindOf(row.provider);
        return { provider: row.provider, id: row.id, ...(kind ? { kind } : {}) };
      }),
    };
  });
}
