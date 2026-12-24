/**
 * The line each ranked search writes to the log: counts, times, source names,
 * the ranker and the outcome. A search keeps its full record in memory
 * (`RankedSearchLog`, with every candidate's id), but an id is a file path, a
 * note's file name or a commit subject, and a failure can quote a provider's or
 * a model's own words, so neither is written, at any level.
 */

import { classifyFailoverReason } from "../agents/pi-embedded-helpers/errors.js";
import type { HydratedSearchLog, HydrateLogExtra } from "./context-search-hydrated.js";
import type { RankedLogCandidate, RankedSearchLog } from "./context-search-rankers.js";

/** Failures this code words itself, as the code the log gives each. */
const OWN_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bdid not answer within\b|\btimed out\b/i, "timeout"],
  [/\banswered with nothing\b|\breturned no answers?\b/i, "empty-answer"],
  [/\breturned only reasoning\b/i, "only-reasoning"],
  [/\banswer could not be read\b|\bdoes not match its type\b/i, "unreadable-answer"],
  [/\bnamed none of the candidates\b/i, "named-no-candidate"],
  [/\bout of credits\b/i, "billing"],
  [/\bcredentials were rejected\b/i, "auth"],
  [/\bcould not reach\b/i, "unreachable"],
  [/\bdeclined to answer\b/i, "declined"],
  [/(?:^|: )no (?:judgement or chat model|ranker)\b|\bhas no model\b/i, "no-model"],
  [/\btoo large for the model\b/i, "too-large"],
];

/**
 * A failure as the log gives it: codes from a fixed list, and the HTTP status
 * when there was one, so an outage still shows. `other` is a failure none of
 * them fits; the agent's own result still says what it was.
 */
export function searchFailureCodes(reason: string): string {
  const codes = new Set<string>();
  for (const part of reason.split("; ")) {
    const own = OWN_REASONS.find(([pattern]) => pattern.test(part))?.[1];
    const status = /\bHTTP (\d{3})\b/.exec(part)?.[1];
    codes.add((own ?? classifyFailoverReason(part) ?? "other") + (status ? ` (HTTP ${status})` : ""));
  }
  return [...codes].join(", ");
}

type Tally = Record<string, number>;

function add(tally: Tally, key: string, by = 1): void {
  tally[key] = (tally[key] ?? 0) + by;
}

type LoggedKind = { found: number; shown: number; notShown?: Tally };

/** Why a candidate is not in the result. */
function whyNotShown(candidate: RankedLogCandidate): string {
  if (candidate.dropped) {
    return candidate.dropped;
  }
  if (candidate.capped) {
    return `${candidate.capped}-cap`;
  }
  return candidate.probability === undefined ? "unranked" : "not-chosen";
}

function countCandidates(entry: Pick<RankedSearchLog, "candidates"> & { hydrate?: HydrateLogExtra }) {
  const kinds: Record<string, LoggedKind> = {};
  const sources: Tally = {};
  const count = (kind: string, source: string, missed: string | undefined) => {
    const row = (kinds[kind] ??= { found: 0, shown: 0 });
    row.found += 1;
    if (missed === undefined) {
      row.shown += 1;
    } else {
      add((row.notShown ??= {}), missed);
    }
    add(sources, source);
  };
  for (const candidate of entry.candidates) {
    count(candidate.kind, candidate.source, candidate.shown ? undefined : whyNotShown(candidate));
  }
  for (const decision of entry.hydrate?.decisions ?? []) {
    // A pointer that is not shown was past the caller's `limit`.
    const missed = decision.action === "pointer" ? "past-limit" : decision.reason;
    count(decision.kind, decision.source, decision.shown ? undefined : missed);
  }
  return { kinds, sources };
}

function hydrateCounts(hydrate: HydrateLogExtra) {
  const actions: Tally = {};
  for (const decision of hydrate.decisions) {
    add(actions, decision.action);
  }
  return {
    usedBytes: hydrate.usedBytes,
    aimBytes: hydrate.aimBytes,
    actions,
    pointersNotShown: hydrate.pointersNotShown,
    ...(hydrate.failedGroups.length > 0
      ? { failedGroups: hydrate.failedGroups.map((group) => ({ ...group, reason: searchFailureCodes(group.reason) })) }
      : {}),
    // A problem names the item it hit, so only how many there were.
    ...(hydrate.problems ? { problems: hydrate.problems.length } : {}),
  };
}

/**
 * The log line of one ranked or hydrated search. Each field is named here, so
 * one added to the in-memory record stays out of the log until it is chosen.
 */
export function searchLogLine(entry: RankedSearchLog & Partial<Pick<HydratedSearchLog, "search" | "hydrate">>) {
  const { reason, attempts, invented, hydrate } = entry;
  return {
    ...(entry.search ? { search: entry.search } : {}),
    outcome: entry.outcome,
    ...(reason ? { reason: searchFailureCodes(reason) } : {}),
    ...(entry.ranker ? { ranker: entry.ranker } : {}),
    ...(entry.step ? { step: entry.step } : {}),
    ...(entry.ruleId ? { ruleId: entry.ruleId } : {}),
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.level ? { level: entry.level } : {}),
    ...(entry.latencyMs !== undefined ? { latencyMs: entry.latencyMs } : {}),
    ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}), // secret-scan-ok: a token count
    ...(entry.outputTokens !== undefined ? { outputTokens: entry.outputTokens } : {}), // secret-scan-ok: a token count
    ...(entry.thresholds ? { thresholds: entry.thresholds } : {}),
    ...(attempts
      ? {
          attempts: attempts.map((attempt) => ({
            provider: attempt.provider,
            model: attempt.model,
            ...(attempt.level ? { level: attempt.level } : {}),
            reason: searchFailureCodes(attempt.reason),
          })),
        }
      : {}),
    ...countCandidates(entry),
    // Keys the ranker made up are its own words.
    ...(invented ? { invented: invented.length } : {}),
    ...(hydrate ? { hydrate: hydrateCounts(hydrate) } : {}),
  };
}
