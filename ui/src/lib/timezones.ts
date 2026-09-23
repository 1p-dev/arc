/**
 * Timezones for choosing one: the zones this browser knows, each with its
 * current UTC offset and a place name to search by, and the search itself.
 *
 * The list is `Intl.supportedValuesOf("timeZone")` (canonical IANA names such
 * as `Europe/Malta`), the same source the runtime checks a stored zone against.
 * Offsets are the offset NOW, so a zone with daylight saving shows and matches
 * its summer offset in summer. `TimezonePicker` is the one component that
 * presents these; everything here is pure so it can be tested without a DOM.
 */

export type TimeZoneOption = {
  /** The IANA name, the value stored and sent. */
  id: string;
  /** The place, from the last segment: `America/New_York` is "New York". */
  city: string;
  /** Everything before it: "America", or "America / Argentina". Empty for `UTC`. */
  region: string;
  /** Minutes east of UTC at the moment the option was described. */
  offsetMinutes: number;
  /** `UTC+02:00`, `UTC-05:00`, `UTC+00:00`. */
  offsetLabel: string;
};

/** The one zone offered without a place: people who keep UTC ask for it by that name. */
export const UTC_ZONE = "UTC";

/** Every other name for UTC a browser may report as its own zone. */
const UTC_ALIASES = /^(?:Etc\/)?(?:UTC|UCT|GMT|GMT0|Universal|Zulu|Greenwich)$/;

/**
 * The zones a person chooses from: every place this browser knows (`Region/City`
 * names), plus `UTC`. The fixed-offset `Etc/*` zones and bare abbreviations are
 * left out, because a person keeps a place's time, not an offset. Empty when
 * this browser cannot list its zones.
 */
export function supportedTimeZones(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: "timeZone") => string[] };
  let all: string[] = [];
  try {
    all = typeof intl.supportedValuesOf === "function" ? intl.supportedValuesOf("timeZone") : [];
  } catch {
    all = [];
  }
  const places = all.filter((zone) => zone.includes("/") && !zone.startsWith("Etc/"));
  return places.length > 0 ? [...places, UTC_ZONE] : [];
}

/**
 * This browser's own zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`),
 * when it reports one. Any other name for UTC (`Etc/UTC`, `GMT`) is `UTC`.
 */
export function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof zone !== "string" || !zone.trim()) return undefined;
    return UTC_ALIASES.test(zone) ? UTC_ZONE : zone;
  } catch {
    return undefined;
  }
}

/** Whether this browser's `Intl` accepts the name as a timezone. */
export function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// Formatters are costly to build and there are about 420 zones, so each is
// built once per zone and reused for every render and every tick.
const partsFormatters = new Map<string, Intl.DateTimeFormat>();
const clockFormatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = partsFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsFormatters.set(zone, formatter);
  }
  return formatter;
}

/** Minutes east of UTC for `zone` at `at`: the wall clock there, read as UTC, minus the instant. */
export function timeZoneOffsetMinutes(zone: string, at: Date): number {
  const instant = Math.floor(at.getTime() / 1000) * 1000;
  const parts: Record<string, number> = {};
  for (const part of partsFormatter(zone).formatToParts(new Date(instant))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const wallClockAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((wallClockAsUtc - instant) / 60_000);
}

/** `UTC+02:00` for 120, `UTC-03:30` for -210, `UTC+00:00` for 0. */
export function formatUtcOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, "0");
  const mins = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hours}:${mins}`;
}

/** The time now in `zone`, as this browser writes hours and minutes. */
export function formatZoneClock(zone: string, at: Date): string {
  let formatter = clockFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "2-digit", minute: "2-digit" });
    clockFormatters.set(zone, formatter);
  }
  return formatter.format(at);
}

function placeName(segment: string): string {
  return segment.replace(/_/g, " ");
}

/** A zone as an option: place, region and its offset at `at`. */
export function describeTimeZone(zone: string, at: Date): TimeZoneOption {
  const segments = zone.split("/");
  const city = placeName(segments[segments.length - 1] ?? zone);
  const region = segments.slice(0, -1).map(placeName).join(" / ");
  const offsetMinutes = timeZoneOffsetMinutes(zone, at);
  return { id: zone, city, region, offsetMinutes, offsetLabel: formatUtcOffset(offsetMinutes) };
}

/**
 * The options to offer, sorted by offset and then by place, as calendar apps
 * list them. `extra` adds zones the list may lack (a stored value, the
 * browser's own zone under an older name), once each.
 */
export function timeZoneOptions(at: Date, extra: Array<string | null | undefined> = []): TimeZoneOption[] {
  const ids = new Set(supportedTimeZones());
  for (const zone of extra) {
    if (zone && isKnownTimeZone(zone)) ids.add(zone);
  }
  return [...ids]
    .map((zone) => describeTimeZone(zone, at))
    .sort((a, b) => a.offsetMinutes - b.offsetMinutes || a.city.localeCompare(b.city) || a.id.localeCompare(b.id));
}

const OFFSET_QUERY = /^(?:utc|gmt)?\s*([+\-\u2212])\s*(\d{1,2})(?:[:.]?(\d{2}))?$/;

/**
 * An offset the operator typed, in minutes east of UTC, or null when the query
 * is not one. Takes `+2`, `-5`, `+5:30`, `+0530`, `UTC+2`, `GMT-03:00`, and a
 * bare `UTC` or `GMT` for zero. A number without a sign is a place search.
 */
export function parseOffsetQuery(query: string): number | null {
  const text = query.trim().toLowerCase();
  if (text === "utc" || text === "gmt") return 0;
  const match = OFFSET_QUERY.exec(text);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = match[3] ? Number(match[3]) : 0;
  if (hours > 14 || minutes >= 60) return null;
  const sign = match[1] === "+" ? 1 : -1;
  return sign * (hours * 60 + minutes);
}

/** Lower case, no accents, and `_` or `/` read as spaces, so "sao paulo" finds `America/Sao_Paulo`. */
function normalise(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether an option answers the query: every word of it appears in the place,
 * the region or the IANA name, or the query is an offset the zone has now.
 */
export function timeZoneMatches(option: TimeZoneOption, query: string): boolean {
  const needle = normalise(query);
  if (!needle) return true;
  const offset = parseOffsetQuery(query);
  if (offset !== null && option.offsetMinutes === offset) return true;
  const haystack = normalise(`${option.id} ${option.city} ${option.region}`);
  return needle.split(" ").every((word) => haystack.includes(word));
}

/** The options that answer the query, in their given order. */
export function filterTimeZones(options: TimeZoneOption[], query: string): TimeZoneOption[] {
  if (!query.trim()) return options;
  return options.filter((option) => timeZoneMatches(option, query));
}
