/**
 * Is this a time zone name the runtime accepts for a person? The one rule, for
 * every write path that stores one: the operator card's `timezone` (the
 * contacts RPC, `operator_notes`, the boot migration, the one-time agent
 * update) and the browser's timezone hint.
 *
 * STRICT, BY DESIGN (operator, 2026-09-23: "it should know to reject if not
 * correct format from the llm"). Accepted:
 *   - a zone this runtime's own `Intl` lists (`Intl.supportedValuesOf`), such
 *     as `Europe/Malta` or `America/New_York`;
 *   - an IANA `Region/City` name this runtime's `Intl` resolves to a listed
 *     zone, spelled as the IANA database spells it (`Asia/Kolkata`, which an
 *     older ICU lists as `Asia/Calcutta`): a browser picker and this runtime
 *     can carry different ICU data, and both names are real IANA names;
 *   - `UTC`, for an operator who asks for it.
 * Refused: abbreviations (`CET`, `EST`), offsets (`GMT+2`, `+02:00`), the
 * fixed-offset `Etc/*` zones, a bare city (`Malta`), legacy aliases outside a
 * region (`US/Eastern`) and any other spelling or casing. A refusal names the
 * expected form and suggests the nearest valid zones, so a model can correct
 * itself and retry; nothing is stored on one.
 *
 * Pure: `Intl` only, no I/O, so any module may import it.
 */

export const INVALID_TIMEZONE_CODE = "invalid_timezone";

/** The expected form, as a refusal names it. */
export const IANA_TIME_ZONE_EXPECTED =
  "a canonical IANA time zone name in Region/City form, such as Europe/London or America/New_York";

const MAX_TIME_ZONE_LENGTH = 64;
const MAX_SUGGESTIONS = 5;

/**
 * The IANA regions a person's zone lives in. Every zone `Intl` lists sits under
 * one of these; `Etc/*` (fixed offsets) and the legacy top-level aliases do not.
 */
const REGIONS = [
  "Europe",
  "America",
  "Asia",
  "Africa",
  "Australia",
  "Pacific",
  "Atlantic",
  "Indian",
  "Antarctica",
  "Arctic",
] as const;
const REGION_NAME = new RegExp(`^(?:${REGIONS.join("|")})(?:/[A-Z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*)+$`);

export type TimeZoneCheck =
  | { ok: true; timeZone: string }
  | { ok: false; code: typeof INVALID_TIMEZONE_CODE; message: string; expected: string; suggestions: string[] };

let listedMemo: { list: readonly string[]; set: ReadonlySet<string> } | undefined;
function listed(): { list: readonly string[]; set: ReadonlySet<string> } {
  if (!listedMemo) {
    const list = Intl.supportedValuesOf("timeZone");
    listedMemo = { list, set: new Set(list) };
  }
  return listedMemo;
}

/** What this runtime's `Intl` makes of a name, or undefined when it refuses it. */
function resolveWithIntl(name: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function isAcceptedName(name: string): boolean {
  if (name === "UTC") {
    return true;
  }
  const { set } = listed();
  if (set.has(name)) {
    return true;
  }
  // An IANA name this ICU lists under another spelling (a renamed city).
  // Every segment of a real IANA name carries a lowercase letter, which is
  // what keeps `Asia/KOLKATA` out while `Knox_IN` stays in.
  if (!REGION_NAME.test(name) || !name.split("/").every((segment) => /[a-z]/.test(segment))) {
    return false;
  }
  const resolved = resolveWithIntl(name);
  return resolved !== undefined && set.has(resolved);
}

/**
 * Check a time zone name. `hint` (the browser's zone, when known) is offered
 * first among the suggestions when it fits what was asked for.
 */
export function checkIanaTimeZone(value: unknown, options: { hint?: string; nowMs?: number } = {}): TimeZoneCheck {
  const name = typeof value === "string" ? value : "";
  if (name && name.length <= MAX_TIME_ZONE_LENGTH && isAcceptedName(name)) {
    return { ok: true, timeZone: name };
  }
  const suggestions = suggestTimeZones(name, options);
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
  return {
    ok: false,
    code: INVALID_TIMEZONE_CODE,
    message:
      `${shown} is not a time zone name this instance accepts. Use ${IANA_TIME_ZONE_EXPECTED}; ` +
      `abbreviations (CET), offsets (GMT+2) and bare city names are refused.` +
      (suggestions.length > 0
        ? ` Nearest valid zones: ${suggestions.join(", ")}.`
        : " Ask the operator which city's time they keep."),
    expected: IANA_TIME_ZONE_EXPECTED,
    suggestions,
  };
}

/** True when `value` is a name `checkIanaTimeZone` accepts. */
export function isAcceptedTimeZone(value: unknown): value is string {
  return checkIanaTimeZone(value).ok;
}

// ---------------------------------------------------------------------------
// Suggestions: best effort, never a decision. The refusal is what matters; the
// suggestions only save a round trip.
// ---------------------------------------------------------------------------

const REGION_SET: ReadonlySet<string> = new Set(REGIONS);

/** True when the zone's first segment is one of the IANA regions above. */
function isRegionZone(name: string): boolean {
  const slash = name.indexOf("/");
  return slash > 0 && REGION_SET.has(name.slice(0, slash));
}

function cityOf(zone: string): string {
  return (zone.split("/").pop() ?? zone).toLowerCase();
}

function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function editDistance(left: string, right: string, ceiling: number): number {
  if (Math.abs(left.length - right.length) > ceiling) {
    return ceiling + 1;
  }
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      const cell = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current.push(cell);
      rowMin = Math.min(rowMin, cell);
    }
    if (rowMin > ceiling) {
      return ceiling + 1;
    }
    previous = current;
  }
  return previous[right.length];
}

/** Zones whose city reads like the text asked for: `Malta`, `new york`, `Europe/Londn`. */
function nameMatches(input: string): string[] {
  const whole = normalizeQuery(input);
  const tail = normalizeQuery(input.split("/").pop() ?? input);
  const queries = [...new Set([tail, whole])].filter((query) => /[a-z]/.test(query) && query.length >= 3);
  if (queries.length === 0) {
    return [];
  }
  const scored: { zone: string; score: number; index: number }[] = [];
  listed().list.forEach((zone, index) => {
    if (!isRegionZone(zone)) {
      return;
    }
    const city = cityOf(zone);
    let best = Number.POSITIVE_INFINITY;
    for (const query of queries) {
      if (city === query) {
        best = Math.min(best, 0);
      } else if (city.startsWith(query) || (query.startsWith(city) && city.length >= 4)) {
        best = Math.min(best, 1);
      } else if (city.includes(query)) {
        best = Math.min(best, 2);
      } else {
        const distance = editDistance(city, query, 2);
        if (distance <= 2) {
          best = Math.min(best, 3 + distance);
        }
      }
    }
    if (Number.isFinite(best)) {
      scored.push({ zone, score: best, index });
    }
  });
  return scored.toSorted((a, b) => a.score - b.score || a.index - b.index).map((entry) => entry.zone);
}

/** Minutes east of UTC written in the text: `GMT+2`, `UTC-05:30`, `+02:00`. Read as a person means it. */
function offsetWritten(input: string): number | undefined {
  const match = /^(?:utc|gmt)?\s*([+\-−])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(input.trim());
  if (!match) {
    return undefined;
  }
  const hours = Number(match[2]);
  const minutes = match[3] ? Number(match[3]) : 0;
  if (hours > 14 || minutes > 59) {
    return undefined;
  }
  const sign = match[1] === "+" ? 1 : -1;
  return sign * (hours * 60 + minutes);
}

/** A zone's offset from UTC at `nowMs`, in minutes east, or undefined. */
function currentOffset(zone: string, nowMs: number): number | undefined {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(new Date(nowMs))
      .find((entry) => entry.type === "timeZoneName")?.value;
    if (!part) {
      return undefined;
    }
    if (part === "GMT") {
      return 0;
    }
    const match = /^GMT([+\-−])(\d{2}):(\d{2})$/.exec(part);
    if (!match) {
      return undefined;
    }
    return (match[1] === "+" ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3]));
  } catch {
    return undefined;
  }
}

/** Zones at `offset` right now, one region at a time so the list is not one continent. */
function offsetMatches(offset: number, nowMs: number): string[] {
  const byRegion = new Map<string, string[]>();
  for (const zone of listed().list) {
    if (!isRegionZone(zone) || currentOffset(zone, nowMs) !== offset) {
      continue;
    }
    const region = zone.split("/")[0];
    byRegion.set(region, [...(byRegion.get(region) ?? []), zone]);
  }
  const interleaved: string[] = [];
  for (let round = 0; interleaved.length < MAX_SUGGESTIONS * 2; round += 1) {
    let added = false;
    for (const region of REGIONS) {
      const zone = byRegion.get(region)?.[round];
      if (zone) {
        interleaved.push(zone);
        added = true;
      }
    }
    if (!added) {
      break;
    }
  }
  return interleaved;
}

function suggestTimeZones(input: string, options: { hint?: string; nowMs?: number }): string[] {
  const nowMs = options.nowMs ?? Date.now();
  const hint = options.hint && isAcceptedName(options.hint) ? options.hint : undefined;
  const out: string[] = [];
  const add = (zone: string | undefined) => {
    if (zone && !out.includes(zone) && isAcceptedName(zone)) {
      out.push(zone);
    }
  };

  const resolved = input ? resolveWithIntl(input) : undefined;
  // What this runtime's Intl makes of it (`CET` -> Europe/Brussels,
  // `US/Eastern` -> America/New_York, `europe/malta` -> Europe/Malta).
  if (resolved && (isRegionZone(resolved) || resolved === "UTC")) {
    add(resolved);
  }
  const offset =
    offsetWritten(input) ?? (resolved && !isRegionZone(resolved) ? currentOffset(resolved, nowMs) : undefined);
  const resolvedOffset = resolved && isRegionZone(resolved) ? currentOffset(resolved, nowMs) : undefined;
  const wantedOffset = offset ?? resolvedOffset;
  if (hint && wantedOffset !== undefined && currentOffset(hint, nowMs) === wantedOffset) {
    add(hint);
  }
  for (const zone of nameMatches(input)) {
    add(zone);
  }
  if (wantedOffset === 0) {
    add("UTC");
  }
  if (wantedOffset !== undefined) {
    for (const zone of offsetMatches(wantedOffset, nowMs)) {
      add(zone);
    }
  }
  return out.slice(0, MAX_SUGGESTIONS);
}
