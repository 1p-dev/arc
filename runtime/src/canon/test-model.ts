/**
 * Canon fact: which model a connectivity Test uses, per provider.
 *
 * Operator directive (#500, verbatim): "model catalogue should have an agent
 * set for each testing - it should be lowest cost, quickest, text able - no
 * hardcoding." Before this fact the UI kept a hand-written provider->model
 * map plus a local "cheapest" heuristic, and the heuristic chose
 * `player-one-dev-fake/echo-error` -- the failure-injection fixture -- so dev-fake
 * Tests failed sporadically by design of the PICK, not the credential.
 *
 * Two exports own the whole fact:
 *
 * - `selectProviderTestModel` is the derivation: a row that can carry a chat
 *   (graded `agentic: native`) when the provider has one, then lowest known
 *   cost, then quickest (non-reasoning, then the smaller window), text-capable,
 *   never a fault-injection row. Consumed server-side by `models.list`, which stamps
 *   the winner per provider (`testModel: true`) so the UI reads a verdict off
 *   the wire instead of keeping a copy of the logic.
 * - `FAULT_INJECTION_MODEL_FLAG` is the exclusion flag's KEY. Row definitions
 *   whose purpose is failure injection (dev-fake `echo-error`) set it by
 *   importing this constant -- never by restating the string -- so the flag
 *   vocabulary has one owner. The flag rides the model definition in config,
 *   through catalogue assembly, onto the wire.
 */

import type { ModelCatalogEntry } from "../agents/model-catalog.js";

export const FAULT_INJECTION_MODEL_FLAG = "faultInjection" as const;

/** A catalogue row (or config model definition) that may carry the flag. */
export type FaultInjectionFlagged = { [FAULT_INJECTION_MODEL_FLAG]?: boolean };

/** The slice of a catalogue row the derivation reads -- Picked from the real
 * entry type (type-only) so the shape cannot drift from the catalogue. */
export type TestModelCandidate = FaultInjectionFlagged &
  Pick<
    ModelCatalogEntry,
    "id" | "provider" | "cost" | "costUnknown" | "input" | "reasoning" | "contextWindow" | "grades" | "capabilities"
  >;

export function isFaultInjectionModel(entry: FaultInjectionFlagged): boolean {
  return entry[FAULT_INJECTION_MODEL_FLAG] === true;
}

function isTextCapable(entry: TestModelCandidate): boolean {
  // An absent input list means text (the catalogue default); an explicit list
  // must include text for a text probe to be answerable. A chat-unsupported
  // specialist (image/live rows) cannot serve the probe turn at all: an
  // image-only provider (fal) probed as chat 401s, so undefined beats a
  // doomed probe -- migrated from the UI's pickCheapest, where it was earned.
  if (entry.capabilities?.chat === "unsupported") {
    return false;
  }
  return entry.input === undefined || entry.input.includes("text");
}

/**
 * Whether the row can carry a chat: graded `agentic: native`, the catalogue's
 * master grade for driving a tool-using conversation. An ungraded row (an
 * uncurated or discovered model) counts, as the catalogue's own default does.
 * The Test answers "does this account work for chatting?", so a specialist the
 * catalogue grades `limited` is not a fair witness even when it is the
 * cheapest text row: xAI's grok-build-0.1, a coding model, was the pick and
 * failed the Test on a parameter its fixed reasoning refuses, while chat on the
 * same account worked.
 */
function isChatDriver(entry: TestModelCandidate): boolean {
  return (entry.capabilities?.agentic ?? "native") === "native";
}

/** The catalogue's cost grade for the model on this provider (0 to 10, from
 * the list price, on one scale across every provider); a row the catalogue
 * does not grade ranks last, so
 * the probe prefers a model whose cost is a known fact. */
function costGradeRank(entry: TestModelCandidate): number {
  return entry.grades?.provider?.cost ?? Number.POSITIVE_INFINITY;
}

/** Combined per-token price; unknown price is NOT cheapest -- "lowest cost"
 * must be a known fact, so unpriced rows rank behind every priced one. */
function totalCost(entry: TestModelCandidate): number {
  if (entry.costUnknown === true || !entry.cost) {
    return Number.POSITIVE_INFINITY;
  }
  return entry.cost.input + entry.cost.output;
}

/**
 * Version parsed from a model id, for the OLDEST-first tie-break. Newest ids
 * are the ones a subscription may not have been granted yet -- picking them
 * made GPT/Grok tests fail with "model does not exist" -- so among equally
 * cheap rows the oldest is the most portable probe target. Single-segment
 * versions (claude-opus-5) scale as MAJOR.0 so they do not parse to zero and
 * read as the oldest row (migrated from the UI's modelVersion, fix included).
 */
function parsedVersion(entry: TestModelCandidate): number {
  const verMatch = entry.id.match(/(\d+)[.-](\d+)/);
  if (verMatch) {
    return Number(verMatch[1]) * 100 + Number(verMatch[2]);
  }
  const dateMatch = entry.id.match(/(\d{8})/);
  if (dateMatch) {
    return Number(dateMatch[1]) / 100_000;
  }
  const majorMatch = entry.id.match(/(\d+)/);
  if (majorMatch) {
    return Number(majorMatch[1]) * 100;
  }
  return 0;
}

/**
 * The test-model derivation, every rule carrying the failure that earned it:
 * only rows that can carry a chat (isChatDriver) while the provider has any,
 * else its other text rows, so a provider of small models is still testable;
 * then the lowest cost grade first (unknown last), then lowest known USD price,
 * then non-reasoning ("quickest"), then the OLDEST id (plan
 * portability), then the smaller window, then id for determinism.
 * Fault-injection rows are excluded outright -- a provider with ONLY flagged
 * rows yields undefined, which callers surface as "nothing testable" rather
 * than picking a model built to fail.
 */
export function selectProviderTestModel<T extends TestModelCandidate>(
  models: readonly T[],
  provider: string,
): T | undefined {
  const wanted = provider.trim().toLowerCase();
  const textRows = models.filter(
    (entry) => entry.provider.toLowerCase() === wanted && isTextCapable(entry) && !isFaultInjectionModel(entry),
  );
  const chatDrivers = textRows.filter(isChatDriver);
  const candidates = chatDrivers.length > 0 ? chatDrivers : textRows;
  if (candidates.length === 0) {
    return undefined;
  }
  return [...candidates].toSorted((a, b) => {
    const byGrade = costGradeRank(a) - costGradeRank(b);
    if (byGrade !== 0 && !Number.isNaN(byGrade)) {
      return byGrade;
    }
    const byCost = totalCost(a) - totalCost(b);
    if (byCost !== 0 && !Number.isNaN(byCost)) {
      return byCost;
    }
    const byReasoning = Number(a.reasoning === true) - Number(b.reasoning === true);
    if (byReasoning !== 0) {
      return byReasoning;
    }
    const byAge = parsedVersion(a) - parsedVersion(b);
    if (byAge !== 0) {
      return byAge;
    }
    const byWindow = (a.contextWindow ?? Number.MAX_SAFE_INTEGER) - (b.contextWindow ?? Number.MAX_SAFE_INTEGER);
    if (byWindow !== 0) {
      return byWindow;
    }
    return a.id.localeCompare(b.id);
  })[0];
}
