// How the models tool shows and filters a chat model's grades: the two groups
// the catalogue projects (curated-models.ts `gradesOf`), the model itself
// across every provider (`global`) and the model on this provider
// (`provider`). One place for both the chat list and the kind lists, so a
// compact token, a full field, a filter and a sort read the grades alike.

import {
  GRADE_MAX,
  type GlobalGradeName,
  type GradeEvidence,
  type ProjectedGrades,
  type ProviderGrades,
} from "../../catalog/curated-models.js";

type GradeGroup = "global" | "provider";
type ProviderGradeName = "power" | "speed" | "cost" | "relativeCost";

/** Each grade filter: the group and grade it reads, and which way it bounds. */
export const GRADE_FILTERS = {
  minPower: { group: "provider", grade: "power", bound: "min" },
  maxCost: { group: "provider", grade: "cost", bound: "max" },
  minSpeed: { group: "provider", grade: "speed", bound: "min" },
  maxRelativeCost: { group: "provider", grade: "relativeCost", bound: "max" },
  minOverall: { group: "global", grade: "overall", bound: "min" },
  minReasoning: { group: "global", grade: "reasoning", bound: "min" },
  minCoding: { group: "global", grade: "coding", bound: "min" },
  minAgent: { group: "global", grade: "agent", bound: "min" },
} as const satisfies Record<
  string,
  { group: GradeGroup; grade: ProviderGradeName | GlobalGradeName; bound: "min" | "max" }
>;
export type GradeFilterName = keyof typeof GRADE_FILTERS;
export const GRADE_FILTER_NAMES = Object.keys(GRADE_FILTERS) as GradeFilterName[];
export type GradeBounds = Partial<Record<GradeFilterName, number>>;

/** A sort key: a grade, best first (the most capable or fastest, the cheapest). */
export const GRADE_SORT_KEYS = [
  "overall",
  "reasoning",
  "coding",
  "agent",
  "power",
  "speed",
  "cost",
  "relativeCost",
] as const;
export type GradeSortKey = (typeof GRADE_SORT_KEYS)[number];

const GLOBAL_SORT_KEYS: ReadonlySet<string> = new Set(["overall", "reasoning", "coding", "agent"]);
/** Where lower is better. */
const CHEAPER_FIRST: ReadonlySet<string> = new Set(["cost", "relativeCost"]);

/** A grade bound: a whole number from 0 to GRADE_MAX, or undefined when absent or out of range. */
export function readGradeBound(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= GRADE_MAX ? n : undefined;
}

/** The grade bounds among a tool call's parameters. */
export function readGradeBounds(params: Record<string, unknown>): GradeBounds {
  return Object.fromEntries(
    GRADE_FILTER_NAMES.flatMap((name) => {
      const bound = readGradeBound(params[name]);
      return bound === undefined ? [] : [[name, bound]];
    }),
  );
}

export function hasGradeBounds(bounds: GradeBounds): boolean {
  return Object.keys(bounds).length > 0;
}

/** One grade of a row, or undefined when the row does not carry it. */
function gradeOf(grades: ProjectedGrades | undefined, group: GradeGroup, grade: string): number | undefined {
  const value = (grades?.[group] as Record<string, unknown> | null | undefined)?.[grade];
  return typeof value === "number" ? value : undefined;
}

/**
 * Whether a row's grades meet every bound. A row without a bounded grade never
 * does, as an uncurated row never matches a capability filter: filters select
 * facts, and an unknown is not a match.
 */
export function matchesGradeBounds(grades: ProjectedGrades | undefined, bounds: GradeBounds): boolean {
  return (Object.entries(bounds) as Array<[GradeFilterName, number]>).every(([name, limit]) => {
    const filter = GRADE_FILTERS[name];
    const value = gradeOf(grades, filter.group, filter.grade);
    return value !== undefined && (filter.bound === "min" ? value >= limit : value <= limit);
  });
}

export function isGradeSortKey(value: unknown): value is GradeSortKey {
  return typeof value === "string" && (GRADE_SORT_KEYS as readonly string[]).includes(value);
}

/** Orders two rows' grades by `key`, best first; a row without that grade after every row with it. */
export function compareGrades(
  key: GradeSortKey,
  a: ProjectedGrades | undefined,
  b: ProjectedGrades | undefined,
): number {
  const group: GradeGroup = GLOBAL_SORT_KEYS.has(key) ? "global" : "provider";
  const x = gradeOf(a, group, key);
  const y = gradeOf(b, group, key);
  if (x === undefined || y === undefined) {
    return Number(x === undefined) - Number(y === undefined);
  }
  return CHEAPER_FIRST.has(key) ? x - y : y - x;
}

/** The evidence of a family's grades in a word: all independent, all the maker's, or mixed. */
function evidenceWord(evidence: Partial<Record<GlobalGradeName, GradeEvidence>>): string {
  const kinds = new Set(Object.values(evidence));
  return kinds.size > 1 ? "mix" : kinds.has("maker-reported") ? "mkr" : "ind";
}

/**
 * A row's grades on a compact line: the provider group as `P C S rc` (cost `-`
 * without a price; `rc` only where there is a price to go on), and the global
 * group as `ov re cd ag sp` with its evidence, each grade only where the
 * catalogue has it.
 */
export function compactGradeTokens(grades: ProjectedGrades | undefined): string[] {
  const tokens: string[] = [];
  const provider = grades?.provider;
  if (provider) {
    tokens.push(
      [
        `P${provider.power}`,
        `C${provider.cost ?? "-"}`,
        `S${provider.speed}`,
        ...(provider.relativeCost !== undefined ? [`rc${provider.relativeCost}`] : []),
      ].join(" "),
    );
  }
  const global = grades?.global;
  if (global) {
    const parts = (
      [
        ["ov", global.overall],
        ["re", global.reasoning],
        ["cd", global.coding],
        ["ag", global.agent],
        ["sp", global.speed],
      ] as const
    ).flatMap(([label, value]) => (value === undefined ? [] : [`${label}${value}`]));
    if (Object.keys(global.evidence).length > 0) {
      parts.push(evidenceWord(global.evidence));
    }
    if (parts.length > 0) {
      tokens.push(parts.join(" "));
    }
  }
  return tokens;
}

/** The provider group as a field: what a reader weighs, without a pick's own inputs (`powerOff`, `onPlan`). */
function providerField(provider: ProviderGrades): Omit<ProviderGrades, "powerOff" | "onPlan"> {
  const { powerOff: _powerOff, onPlan: _onPlan, ...shown } = provider;
  return shown;
}

/** A row's grades as a field (format full, a pick): each group the catalogue has; undefined when it has neither. */
export function gradesField(grades: ProjectedGrades | undefined):
  | {
      global?: NonNullable<ProjectedGrades["global"]>;
      provider?: Omit<ProviderGrades, "powerOff" | "onPlan">;
    }
  | undefined {
  if (!grades?.global && !grades?.provider) {
    return undefined;
  }
  return {
    ...(grades.global ? { global: grades.global } : {}),
    ...(grades.provider ? { provider: providerField(grades.provider) } : {}),
  };
}

/** What the grades on a row mean, for a tool's legend. */
export const GRADES_LEGEND =
  `Grades, each 0 to ${GRADE_MAX} on ONE scale across every provider (${GRADE_MAX} = most capable, dearest, fastest), ` +
  "in two groups. This model on this provider: P C S rc = power (at its default effort), cost (from its list price, " +
  "each point about double the one below, 0 = free; C- = no price; a bill:plan row costs this instance nothing per token " +
  "whatever its cost grade), speed (at its quickest setting) and relative cost against this provider's other models " +
  "(0 = its cheapest, one point per doubling; on a plan, from the maker's list price, how fast it draws the quota). " +
  "The model itself across every provider: ov re cd ag sp = overall, reasoning, coding, agent and its reference " +
  "speed on the maker's own API, then ind (independent results), mkr (the maker's own results) or mix. A grade " +
  "no source supports is left out.";
