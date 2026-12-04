import { EFFORT_LEVEL_ORDER, type EffortLevel, type EffortSpec } from "../../catalog/catalogue-format.js";
import { clampEffortLevel } from "../../catalog/effort-ladder.js";

/**
 * Pure canon for keeping effort levels out of model display names and folding
 * effort-suffixed variants within the same `(provider, upstream)` group into
 * one display row with Option A effort-to-id dispatch mapping.
 *
 * Folding is display + effort mapping only: every underlying id remains
 * registered in `ModelRegistry` so saved pins, routes, rules, profiles,
 * `[thinking]` suffixes, and `@profile` refs resolve unchanged.
 */

const PINNED_EFFORT_ID_RE = /^(?<base>.+?)\((?<effort>off|minimal|low|medium|high|xhigh|max|adaptive)\)$/iu;
const DASH_EFFORT_ID_RE = /^(?<base>.+?)-(?<effort>minimal|low|medium|high|xhigh|max)$/iu;
const TRAILING_EFFORT_BRACKET_RE =
  /(?:\s*(?:\(\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\)|\[\s*(?:off|minimal|low|medium|high|xhigh|extra\s*high|max|adaptive|thinking)\s*\]))+$/iu;

const LEVEL_RANK = new Map<EffortLevel, number>(EFFORT_LEVEL_ORDER.map((level, index) => [level, index] as const));

export type ParsedEffortVariantId = {
  /** Model id with any trailing effort suffix removed (`gemini-4-neon`, `gemini-4-hydrogen-tiered`). */
  baseId: string;
  /** Parsed effort level when the id carries a trailing effort suffix. */
  effort?: EffortLevel;
  /** `"pinned"` for `model(level)`, `"ceiling"` for `model-level`. */
  kind?: "pinned" | "ceiling";
};

/** Parse a trailing effort suffix off a model id without touching non-effort variants like `-tiered`. */
export function parseEffortVariantId(id: string): ParsedEffortVariantId {
  const trimmed = id.trim();
  const pinned = PINNED_EFFORT_ID_RE.exec(trimmed);
  if (pinned?.groups?.base && pinned.groups.effort) {
    return {
      baseId: pinned.groups.base.trim(),
      effort: pinned.groups.effort.toLowerCase() as EffortLevel,
      kind: "pinned",
    };
  }
  const dashed = DASH_EFFORT_ID_RE.exec(trimmed);
  if (dashed?.groups?.base && dashed.groups.effort) {
    return {
      baseId: dashed.groups.base.trim(),
      effort: dashed.groups.effort.toLowerCase() as EffortLevel,
      kind: "ceiling",
    };
  }
  return { baseId: trimmed };
}

/**
 * Strip trailing parenthesised/bracketed effort words (`(High)`, `(XHigh)`,
 * `(Medium)`, `(Low)`, `(Thinking)`, `[high]`) from a display name while
 * preserving non-effort qualifiers (`(Tiered)`, `(Nano Banana 2)`, `(Custom Tools)`).
 */
export function stripEffortFromModelName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return trimmed;
  }
  const cleaned = trimmed.replace(TRAILING_EFFORT_BRACKET_RE, "").trim();
  return cleaned || trimmed;
}

export type FoldableModelRow = {
  id: string;
  name: string;
  provider: string;
  canonicalRef?: string;
  upstream?: { kind: string; label: string };
  upstreams?: readonly string[];
  effort?: EffortSpec;
  effortVariants?: Record<string, string>;
  foldedIds?: string[];
  off?: boolean;
};

export type FoldedEffortGroup = {
  primaryId: string;
  name: string;
  effort?: EffortSpec;
  effortVariants?: Record<string, string>;
  foldedIds: string[];
};

function rowUpstreams(row: Pick<FoldableModelRow, "upstream" | "upstreams">): string[] {
  if (row.upstreams && row.upstreams.length > 0) {
    return [...new Set(row.upstreams.map((u) => u.trim().toLowerCase()).filter(Boolean))].toSorted();
  }
  const single = row.upstream?.kind?.trim().toLowerCase();
  return single ? [single] : [];
}

function upstreamGroupKey(row: Pick<FoldableModelRow, "upstream" | "upstreams">): string {
  return rowUpstreams(row).join(",");
}

function isUpstreamSubset(sub: readonly string[], sup: readonly string[]): boolean {
  if (sub.length === 0 || sup.length === 0) {
    return false;
  }
  const supSet = new Set(sup);
  return sub.every((u) => supSet.has(u));
}

function effortRank(level: EffortLevel | undefined): number {
  if (!level) {
    return -1;
  }
  if (level === "adaptive") {
    return EFFORT_LEVEL_ORDER.length;
  }
  return LEVEL_RANK.get(level) ?? -1;
}

function memberCeilingRank(row: FoldableModelRow): number {
  const parsed = parseEffortVariantId(row.id);
  if (parsed.effort) {
    return effortRank(parsed.effort);
  }
  const ordinal = (row.effort?.levels ?? []).filter((level) => level !== "off" && level !== "adaptive");
  const top = ordinal.at(-1);
  return top ? effortRank(top) : EFFORT_LEVEL_ORDER.length;
}

function pickRepresentative<T extends FoldableModelRow>(bucket: readonly T[]): T {
  const bare = bucket.find((row) => parseEffortVariantId(row.id).effort === undefined);
  if (bare) {
    return bare;
  }
  let best = bucket[0];
  for (const candidate of bucket.slice(1)) {
    const bestParsed = parseEffortVariantId(best.id);
    const candParsed = parseEffortVariantId(candidate.id);
    const bestScore =
      (bestParsed.kind === "ceiling" ? 1_000 : 0) +
      effortRank(bestParsed.effort) * 10 +
      (best.canonicalRef ? 1 : 0);
    const candScore =
      (candParsed.kind === "ceiling" ? 1_000 : 0) +
      effortRank(candParsed.effort) * 10 +
      (candidate.canonicalRef ? 1 : 0);
    if (candScore > bestScore) {
      best = candidate;
    }
  }
  return best;
}

function pickCleanName<T extends FoldableModelRow>(bucket: readonly T[], representative: T): string {
  const repName = stripEffortFromModelName(representative.name);
  if (repName.toLowerCase() !== representative.id.trim().toLowerCase()) {
    return repName;
  }
  for (const member of bucket) {
    const candidate = stripEffortFromModelName(member.name);
    if (candidate.toLowerCase() !== member.id.trim().toLowerCase()) {
      return candidate;
    }
  }
  return repName;
}

function buildCombinedEffort<T extends FoldableModelRow>(
  bucket: readonly T[],
  representative: T,
): EffortSpec | undefined {
  const specs = bucket.map((row) => row.effort).filter((spec): spec is EffortSpec => spec !== undefined);
  const nonOffLevels = new Set<EffortLevel>();
  let allowsOff = false;
  let allowsAdaptive = false;

  for (const spec of specs) {
    const hasNonOff = spec.levels.some((level) => level !== "off");
    if (hasNonOff && spec.levels.includes("off")) {
      allowsOff = true;
    }
    for (const level of spec.levels) {
      if (level === "adaptive") {
        allowsAdaptive = true;
      } else if (level !== "off") {
        nonOffLevels.add(level);
      }
    }
  }
  for (const row of bucket) {
    const parsed = parseEffortVariantId(row.id);
    if (parsed.effort && parsed.effort !== "off" && parsed.effort !== "adaptive") {
      nonOffLevels.add(parsed.effort);
    }
  }

  if (nonOffLevels.size === 0 && !allowsAdaptive) {
    return representative.effort;
  }

  const levels: EffortLevel[] = [];
  if (allowsOff) {
    levels.push("off");
  }
  for (const level of EFFORT_LEVEL_ORDER) {
    if (level !== "off" && nonOffLevels.has(level)) {
      levels.push(level);
    }
  }
  if (allowsAdaptive) {
    levels.push("adaptive");
  }

  const baseSpec =
    (representative.effort && representative.effort.levels.some((l) => l !== "off")
      ? representative.effort
      : specs.find((spec) => spec.levels.some((l) => l !== "off"))) ?? representative.effort;
  const seed: EffortSpec = {
    ...(baseSpec ?? { levels, native: levels[0], default: levels[0] }),
    levels,
  };
  if (allowsAdaptive) {
    seed.adaptive = true;
  } else {
    delete seed.adaptive;
  }
  seed.default = clampEffortLevel(baseSpec?.default ?? levels[0], seed);
  seed.native = clampEffortLevel(baseSpec?.native ?? seed.default, seed);
  return seed;
}

/**
 * Option A effort-to-id resolution for a folded sibling bucket:
 * 1. Bare id in the same `(provider, upstream)` group when its ladder supports `level`;
 * 2. Exact suffix-matching sibling (`low` -> `-low`, `medium` -> `-medium`, `high` -> `-high`, `xhigh` -> `-xhigh`);
 * 3. Lowest covering ceiling sibling whose ladder includes `level`;
 * 4. Representative row id as fallback.
 */
function buildOptionAVariants<T extends FoldableModelRow>(
  bucket: readonly T[],
  representative: T,
  levels: readonly EffortLevel[],
): Record<string, string> {
  const bare = bucket.find((row) => parseEffortVariantId(row.id).effort === undefined);
  const variants: Record<string, string> = {};

  for (const level of levels) {
    if (bare && bare.effort?.levels.includes(level)) {
      variants[level] = bare.id;
      continue;
    }
    const exactCeiling = bucket.find((row) => {
      const parsed = parseEffortVariantId(row.id);
      return parsed.kind === "ceiling" && parsed.effort === level;
    });
    if (exactCeiling) {
      variants[level] = exactCeiling.id;
      continue;
    }
    const exactPinned = bucket.find((row) => {
      const parsed = parseEffortVariantId(row.id);
      return parsed.kind === "pinned" && parsed.effort === level;
    });
    if (exactPinned) {
      variants[level] = exactPinned.id;
      continue;
    }
    const covering = bucket
      .filter((row) => {
        const parsed = parseEffortVariantId(row.id);
        return parsed.kind !== "pinned" && row.effort?.levels.includes(level);
      })
      .toSorted((a, b) => memberCeilingRank(a) - memberCeilingRank(b));
    if (covering[0]) {
      variants[level] = covering[0].id;
      continue;
    }
    variants[level] = representative.id;
  }

  return variants;
}

/**
 * Fold effort-variant siblings strictly within the same `(provider, upstream)`
 * group into one display row with combined effort ladder and Option A
 * `effortVariants` dispatch mapping. Returns both the folded list and a
 * per-member lookup map so `models.get` for any saved sibling ref exposes the
 * same clean name, combined ladder, and dispatch map.
 */
export function foldEffortVariantEntries<T extends FoldableModelRow>(
  rows: readonly T[],
): { folded: T[]; groupByMemberKey: Map<string, FoldedEffortGroup> } {
  const buckets = new Map<string, T[]>();
  const bucketOrder: string[] = [];

  // Index bare rows by (provider, baseId) so an effort-suffixed row whose
  // upstreams are a strict subset of a bare row's upstreams (e.g. cliproxy
  // `claude-opus-5-5` in ["claude-code","antigravity"] + `claude-opus-5-5-high`
  // in ["antigravity"]) folds into that bare row instead of duplicating its
  // name inside the shared upstream group. Rows in disjoint upstreams never fold.
  const bareByProviderAndBase = new Map<string, T[]>();
  for (const row of rows) {
    const parsed = parseEffortVariantId(row.id);
    if (parsed.effort !== undefined) {
      continue;
    }
    const baseKey = `${row.provider.trim().toLowerCase()}\u0000${parsed.baseId.toLowerCase()}`;
    const list = bareByProviderAndBase.get(baseKey);
    if (list) {
      list.push(row);
    } else {
      bareByProviderAndBase.set(baseKey, [row]);
    }
  }

  for (const row of rows) {
    const providerKey = row.provider.trim().toLowerCase();
    const parsed = parseEffortVariantId(row.id);
    let upstreamKey = upstreamGroupKey(row);
    if (parsed.effort !== undefined) {
      const ownUpstreams = rowUpstreams(row);
      const baseKey = `${providerKey}\u0000${parsed.baseId.toLowerCase()}`;
      const coveringBare = (bareByProviderAndBase.get(baseKey) ?? []).find((bare) => {
        const bareUpstreams = rowUpstreams(bare);
        return bareUpstreams.join(",") !== upstreamKey && isUpstreamSubset(ownUpstreams, bareUpstreams);
      });
      if (coveringBare) {
        upstreamKey = upstreamGroupKey(coveringBare);
      }
    }
    const key = `${providerKey}\u0000${upstreamKey}\u0000${parsed.baseId.toLowerCase()}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.push(row);
    } else {
      buckets.set(key, [row]);
      bucketOrder.push(key);
    }
  }

  const folded: T[] = [];
  const groupByMemberKey = new Map<string, FoldedEffortGroup>();

  for (const key of bucketOrder) {
    const bucket = buckets.get(key);
    if (!bucket || bucket.length === 0) {
      continue;
    }
    const hasEffortVariant = bucket.some((row) => parseEffortVariantId(row.id).effort !== undefined);

    if (bucket.length < 2 || !hasEffortVariant) {
      for (const row of bucket) {
        const cleanName = stripEffortFromModelName(row.name);
        folded.push(cleanName === row.name ? row : { ...row, name: cleanName });
      }
      continue;
    }

    const representative = pickRepresentative(bucket);
    const cleanName = pickCleanName(bucket, representative);
    const combinedEffort = buildCombinedEffort(bucket, representative);
    const effortVariants = combinedEffort
      ? buildOptionAVariants(bucket, representative, combinedEffort.levels)
      : undefined;
    const foldedIds = [...new Set(bucket.map((row) => row.id))];
    const enabledMember = representative.off === true ? bucket.find((row) => row.off === false) : undefined;

    const merged: T = {
      ...representative,
      ...(enabledMember ? { off: enabledMember.off } : {}),
      name: cleanName,
      ...(combinedEffort ? { effort: combinedEffort } : {}),
      ...(effortVariants && Object.keys(effortVariants).length > 0 ? { effortVariants } : {}),
      foldedIds,
    };
    folded.push(merged);

    const group: FoldedEffortGroup = {
      primaryId: representative.id,
      name: cleanName,
      ...(combinedEffort ? { effort: combinedEffort } : {}),
      ...(effortVariants && Object.keys(effortVariants).length > 0 ? { effortVariants } : {}),
      foldedIds,
    };
    for (const member of bucket) {
      groupByMemberKey.set(`${member.provider.trim().toLowerCase()}::${member.id.trim().toLowerCase()}`, group);
    }
  }

  return { folded, groupByMemberKey };
}
