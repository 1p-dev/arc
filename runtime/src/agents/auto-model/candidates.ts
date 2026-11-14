/**
 * The models Auto may choose for a chat, one per model rather than one per
 * provider (private-repo 1p/tasks/auto-model-tool.md).
 *
 * The catalogue's families say which rows are the same model, so Claude Opus
 * 5.5 is one choice whether a subscription, Anthropic's API or a gateway
 * serves it. Each choice keeps its rows in routing's own provider order, the
 * order the implicit default tries providers, so the first row is the one
 * routing would try first and the one Auto pins when the choice wins.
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
  /** When the model came out: its earliest row's release date, ISO YYYY-MM-DD. */
  releasedAt?: string;
  grades: GlobalGrades | null;
  /** The first row's, since that is the row a win pins. */
  contextWindow?: number;
  vision: boolean;
  effort: EffortSpec;
  /** Never empty; the first is the row a win pins. */
  rows: AutoServingRow[];
}

export interface AutoCandidateParams {
  /**
   * The connected providers in routing's own order (the router's
   * connectedProvidersInRoutingOrder): a choice's rows keep this order, so
   * the row a win pins is the one routing would try first.
   */
  providers: readonly string[];
  /** Model keys the operator ignored; automatic choice never takes one. */
  ignored: ReadonlySet<string>;
  /**
   * Model keys the operator keeps out of automatic use (the Not routable list,
   * canon/model-routability.ts). Auto chooses by itself, so it never offers
   * one. Absent: none.
   */
  notRoutable?: ReadonlySet<string>;
  /**
   * Connected providers whose every account is kept out of automatic use for
   * chat, and the models the operator allowed one by one. A model of a kept-out
   * provider is offered only when it is allowed (canon/model-routability.ts);
   * the rest of a provider's rows follow their account and stay out.
   */
  keptOutProviders?: ReadonlySet<string>;
  allowed?: ReadonlySet<string>;
  /** An Auto pick's listed model keys: only these rows are offered. Absent or empty: every eligible row. */
  only?: ReadonlySet<string>;
  kindOf: (provider: string) => AccountKind | undefined;
  /** The catalogue's rows for a provider; tests hand in their own. */
  rowsOf?: (provider: string) => readonly AutoModelRow[];
}

/** The models Auto may choose, in the providers' order. Empty when nothing is eligible. */
export function autoModelChoices(params: AutoCandidateParams): AutoModelChoice[] {
  const rowsOf = params.rowsOf ?? curatedAutoModelRows;
  const providers = [
    ...new Set([...params.providers, ...(params.allowed?.size ? (params.keptOutProviders ?? []) : [])]),
  ];
  const byKey = new Map<string, AutoModelRow[]>();
  for (const provider of providers) {
    for (const row of rowsOf(provider)) {
      const key = modelKey(row.provider, row.id);
      if (
        params.ignored.has(key) ||
        params.notRoutable?.has(key) ||
        (params.keptOutProviders?.has(provider) && !params.allowed?.has(key)) ||
        (params.only && params.only.size > 0 && !params.only.has(key))
      ) {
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
    // ISO dates sort as text; the earliest row is when the model came out.
    const releasedAt = rows
      .map((row) => row.releasedAt)
      .filter((date): date is string => typeof date === "string")
      .toSorted()[0];
    return {
      key,
      name: grades?.name ?? first.name,
      ...(tagline ? { tagline } : {}),
      ...(releasedAt ? { releasedAt } : {}),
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
