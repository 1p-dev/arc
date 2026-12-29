/**
 * One filed record of an arc's record repo (a `tasks/T-*.md` or a
 * `decisions/D-*.md` file) read into the item `arc.records.list` answers. Only
 * the record's own header lines are read: the first `# ` line, the bold
 * `**Field:**` lines (and the `- **Field:**` bullets a decision repeats them
 * in) before the first `## ` heading, and a short summary: the first paragraph
 * of the body, or, when the header runs straight into a `## ` heading (the
 * task template's `## What`), the first paragraph under that heading.
 *
 * Lenient by design: a record is written by people and agents, so a missing
 * or odd header is a missing field (null or absent), never a failure. Pure:
 * the walk (`walk.ts`) hands it the text.
 *
 * The file is a hostile input (an agent in the workspace can write it), so
 * nothing runs a regex over more than a line cut to `LINE_CHARS`, every text
 * field is cut, and text the reader sees is stripped of the characters that
 * hide or reorder it (`shared/text/control-characters.ts`).
 */

import {
  hasControlOrInvisibleCharacter,
  withoutControlOrInvisibleCharacters,
} from "../../shared/text/control-characters.js";

export type RecordKind = "task" | "decision";

export type ParsedRecord = {
  id: string;
  kind: RecordKind;
  title: string;
  status: string | null;
  owner: string | null;
  division: string;
  date: string | null;
  summary: string;
  file: string;
  partOf?: string;
  waitsOn?: string;
  blockedBy?: string;
  /** Every record the header says this one replaces (at most `LINKED_IDS_MAX`), as a record may replace several. */
  replaces?: string[];
  replacedBy?: string[];
};

/** About how long a summary is: the first paragraph, cut at a word near this. */
export const RECORD_SUMMARY_CHARS = 200;
/** A title or a header field's text is cut at this, so one long line cannot fill an answer. */
const FIELD_CHARS = 300;
/** Each line is cut to this before any pattern runs over it. */
const LINE_CHARS = 2_000;
/** The body lines of a summary are gathered until they reach this, a few times what the summary keeps. */
const PARAGRAPH_CHARS = 1_000;
/** The most text `plainText` reads, whoever calls it. */
const PLAIN_TEXT_MAX_CHARS = 4_000;
/**
 * The most distinct header fields a record's header is read for. A real record has a dozen; past this, further
 * `**Field:**` lines are not fields. With `FIELD_CHARS` it bounds the pattern work of one file (the delta look of #191).
 */
export const HEADER_FIELDS_MAX = 40;
/** A file name is at most 255 bytes on every file system a checkout is on; a longer one is no record's. */
const RECORD_NAME_MAX_CHARS = 255;
/** The most record ids a `Replaces` or `Replaced by` line answers. */
export const LINKED_IDS_MAX = 10;

// Every pattern below runs only on a line cut to `LINE_CHARS` (or a file name, which the system caps at 255 bytes),
// and none nests a quantifier inside another or lets two quantifiers compete for the same characters, so each is linear
// in its input. `parse.hostile.test.ts` times each on a worst-case capped line.
/** Anchored at both ends; the id's hex run and the free tail are separated by a literal `-`. */
const ID_OF_FILE = { task: /^(T-[0-9a-f]{6,})(?:-.*)?\.md$/, decision: /^(D-[0-9a-f]{6,})(?:-.*)?\.md$/ } as const;
// The value is `[\s\S]*`, not `.*`: a line separator (U+2028) inside a value must not make the field vanish.
/** Anchored; the field name is at most 60 characters and cannot hold a `*`, so it ends at the first `:**`. */
const HEADER = /^(?:[-*]\s+)?\*\*([^*\n]{1,60}?):\*\*\s*([\s\S]*)$/;
/**
 * A record id as a `Replaces` line writes it: a literal prefix and one bounded run of name characters, each start tried
 * once. Each match is read as a file name is (`linkedIdOf`), so a hex id with a slug after it links by its short id,
 * and a decision named in prose (`D-1125-restart-safeguard-release`) by its whole name (5d06abdb's look at #312).
 */
const RECORD_IDS = /\b([TD]-[0-9A-Za-z][0-9A-Za-z_-]{0,250})/g;
/** Fixed width: at most ten characters are read from each start. */
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const MONTH_PREFIXES = "jan feb mar apr may jun jul aug sep oct nov dec";
/** Day-first word date (`24 Dec 2026`, `7 December 2026`): bounded tokens, single spaces (`plainText` folded). */
const WORD_DATE_DMY =
  /\b(\d{1,2})(?:st|nd|rd|th)? (jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,? (\d{4})\b/i;
/** Month-first word date (`Dec 24, 2026`, `December 24 2026`): bounded tokens, single spaces. */
const WORD_DATE_MDY =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/i;
/** Anchored file-name day: `20YY-MM-DD`, `20YYMMDD`, `YYMMDD`, or `MMDD[a-z]` (never a 6+ hex id). */
const FILE_DATE =
  /^[TD]-(?:(20\d{2})-(\d{2})-(\d{2})|(20\d{2})(\d{2})(\d{2})|(\d{2})(\d{2})(\d{2})|(\d{2})(\d{2})[A-Za-z]?)(?:-|\.md$)/;
/**
 * Up to four words of a status, split by spaces or single hyphens: `in progress`, `done`; not `done - merged`.
 * Anchored; each word ends at a separator, which no word can contain, so each repeat starts where the last ended.
 */
const STATUS_PHRASE = /^[A-Za-z]+(?:[ -][A-Za-z]+){0,3}/;
/** A "Waits on" or "Blocked by" that says there is nothing to wait for. Anchored alternatives of fixed words. */
const NOTHING = /^(nothing|none|no one|nobody|n\/a|-)\.?$/i;
/** Header words a decision uses when it is still a question. */
const OPEN_DECISION_FIELDS = new Set(["until decided", "answered, not yet resolved", "decides"]);

/**
 * The record id a file name carries, or null for a file that is not a record of `kind`. A task's id is its
 * `T-<hex>` prefix, or its whole name without `.md` when named with a date prefix (`T-1201-<slug>.md`,
 * `T-261201-<slug>.md`, `T-20261201-<slug>.md`). A decision's is its `D-<hex>` prefix when it has one (the form
 * `Replaces` lines link by), and otherwise its whole name without `.md`: an arc writes its own decisions as
 * `D-<date>-<slug>.md`, and every one must show (Frank, 25 Nov 2026: "yes, ofc this needs to be a working product").
 */
export function recordIdOfFile(kind: RecordKind, name: string): string | null {
  // A name that hides or reorders text (a bidi override, an escape) is no record's, whatever else it says.
  if (hasControlOrInvisibleCharacter(name)) {
    return null;
  }
  const short = ID_OF_FILE[kind].exec(name)?.[1];
  if (short) {
    if (kind === "decision" && isDateLikeShortId(short)) {
      return wholeDecisionId(name);
    }
    if (kind === "task" && isDateLikeShortId(short)) {
      return wholeDateTaskId(name) ?? short;
    }
    return short;
  }
  return kind === "decision" ? wholeDecisionId(name) : wholeDateTaskId(name);
}

/** The length of the hex short ids Arc writes (`D-004d51d6b7c2`, `T-38349ddb27c2`). */
const WRITTEN_SHORT_ID_HEX = 12;

/**
 * Is a record's hex prefix a date rather than an id: all digits, and not the length of the ids Arc writes? A name
 * like `D-251125-x.md`, `D-20261125-x.md`, `T-261201-x.md` or `T-20261201-x.md` would otherwise take the date as its
 * id, and every record of that day would share it and all but one be left out (5d06abdb's look at #312). Such a name
 * takes its whole name instead.
 */
function isDateLikeShortId(short: string): boolean {
  const hex = short.slice(2);
  if (hex.length === WRITTEN_SHORT_ID_HEX) {
    return false;
  }
  for (const character of hex) {
    if (character < "0" || character > "9") {
      return false;
    }
  }
  return true;
}

/** `D-<anything>.md`, plain string handling: the name without `.md`, or null when it is no such name. */
function wholeDecisionId(name: string): string | null {
  if (!name.startsWith("D-") || !name.endsWith(".md") || name.length > RECORD_NAME_MAX_CHARS) {
    return null;
  }
  const stem = name.slice(0, -".md".length);
  // Something after `D-`, and no path separator or space, which no record file name holds.
  return stem.length > 2 && !stem.includes("/") && !stem.includes("\\") && !stem.includes(" ") ? stem : null;
}

/** `T-<MMDD|YYMMDD|YYYYMMDD>-<slug>.md`, plain string handling: the name without `.md`, or null. */
function wholeDateTaskId(name: string): string | null {
  if (!name.startsWith("T-") || !name.endsWith(".md") || name.length > RECORD_NAME_MAX_CHARS) {
    return null;
  }
  const stem = name.slice(0, -".md".length);
  const dash = stem.indexOf("-", "T-".length);
  if (dash < 0) {
    return null;
  }
  const datePart = stem.slice("T-".length, dash);
  if (datePart.length !== 4 && datePart.length !== 6 && datePart.length !== 8) {
    return null;
  }
  for (const character of datePart) {
    if (character < "0" || character > "9") {
      return null;
    }
  }
  const slug = stem.slice(dash + 1);
  // Something after `T-<date>-`, and no path separator or space, which no record file name holds.
  return slug.length > 0 && !stem.includes("/") && !stem.includes("\\") && !stem.includes(" ") ? stem : null;
}

/** Markdown links to their text, emphasis and code marks dropped, white space folded, hidden characters removed. */
export function plainText(text: string): string {
  const folded = unwrapLinks(text.slice(0, PLAIN_TEXT_MAX_CHARS))
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ");
  // After the white space is folded, so a tab or a line break is a space and not removed.
  return withoutControlOrInvisibleCharacters(folded).trim();
}

/** The most characters of a link's text, and of its target, that `unwrapLinks` reads; a longer one is left as it is. */
const LINK_TEXT_MAX = 300;
const LINK_TARGET_MAX = 500;

/**
 * Markdown links and images to their text (`[text](target)` and `![text](target)` to `text`), in one pass of plain
 * string handling. Where each next `]`, `)` and line break is, is found once from the end, so every `[` is judged in
 * constant time: a text of brackets costs its length, not its length times the text bound (the delta look of #191,
 * where the pattern this replaces cost 21 ms on one hostile file). A link whose text or target is past its bound, or
 * crosses a line break, is left as written.
 */
function unwrapLinks(text: string): string {
  if (!text.includes("](")) {
    return text;
  }
  const n = text.length;
  const nextClose = new Int32Array(n + 1);
  const nextParen = new Int32Array(n + 1);
  const nextBreak = new Int32Array(n + 1);
  nextClose[n] = n;
  nextParen[n] = n;
  nextBreak[n] = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    const c = text.charCodeAt(i);
    nextClose[i] = c === 93 ? i : nextClose[i + 1];
    nextParen[i] = c === 41 ? i : nextParen[i + 1];
    nextBreak[i] = c === 10 ? i : nextBreak[i + 1];
  }
  let out = "";
  let from = 0;
  let i = 0;
  while (i < n) {
    const image = text.charCodeAt(i) === 33 && text.charCodeAt(i + 1) === 91;
    const open = image ? i + 1 : i;
    if (text.charCodeAt(open) !== 91) {
      i += 1;
      continue;
    }
    const close = nextClose[open + 1] ?? n;
    const linkEnd = close + 1 < n && text.charCodeAt(close + 1) === 40 ? (nextParen[close + 2] ?? n) : n;
    const fits =
      close < n &&
      close - open - 1 <= LINK_TEXT_MAX &&
      (nextBreak[open + 1] ?? n) > linkEnd &&
      linkEnd < n &&
      linkEnd - close - 2 <= LINK_TARGET_MAX;
    if (!fits) {
      i += 1;
      continue;
    }
    out += text.slice(from, i) + text.slice(open + 1, close);
    from = linkEnd + 1;
    i = from;
  }
  return out + text.slice(from);
}

function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const head = text.slice(0, max);
  const space = head.lastIndexOf(" ");
  return `${(space > max * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

type Header = { fields: Map<string, string>; rawFields: Map<string, string>; title: string; summary: string };

/** The title, the first value of each header field (lower-cased name), and the summary paragraph. */
function readHeader(text: string): Header {
  const fields = new Map<string, string>();
  const rawFields = new Map<string, string>();
  let title = "";
  let underHeading = false;
  const paragraph: string[] = [];
  let paragraphChars = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().slice(0, LINE_CHARS);
    if (!title && line.startsWith("# ")) {
      title = cut(plainText(line.slice(2)), FIELD_CHARS);
      continue;
    }
    if (line.startsWith("## ")) {
      // The header fields end here. A paragraph already begun ends here too; with none, the first paragraph
      // under this heading is the summary, and the next heading ends the read.
      if (paragraph.length > 0 || underHeading) {
        break;
      }
      underHeading = true;
      continue;
    }
    const header = underHeading || fields.size >= HEADER_FIELDS_MAX ? null : HEADER.exec(line);
    if (header && paragraph.length === 0) {
      const name = header[1].trim().toLowerCase();
      if (!fields.has(name)) {
        // The value is cut to what a field keeps before any pattern runs over it: a bound per line alone let one file
        // of many bracket-filled fields cost a third of a second (the delta look of #191, P2).
        // The raw line stays whole for the record ids it links (a linear scan); only plainText's input is cut.
        rawFields.set(name, header[2]);
        fields.set(name, cut(plainText(header[2].slice(0, FIELD_CHARS * 2)), FIELD_CHARS));
      }
      continue;
    }
    if (!line) {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    if (line.startsWith("#") || line.startsWith(">") || line.startsWith("|")) {
      continue;
    }
    paragraph.push(line);
    paragraphChars += line.length;
    if (paragraphChars >= PARAGRAPH_CHARS) {
      break;
    }
  }
  return { fields, rawFields, title, summary: cut(plainText(paragraph.join(" ")), RECORD_SUMMARY_CHARS) };
}

/**
 * A status line's phrase up to a separator, lower case: `active (queued behind T-...)` is `active`, and
 * `In progress, day 2` is `in progress`.
 */
function statusOf(value: string | undefined): string | null {
  const phrase = value?.match(STATUS_PHRASE)?.[0];
  return phrase ? phrase.toLowerCase() : null;
}

function decisionStatus(header: Header): string {
  const stated = statusOf(header.fields.get("status"));
  if (stated) {
    return stated;
  }
  for (const name of header.fields.keys()) {
    if (OPEN_DECISION_FIELDS.has(name)) {
      return "open";
    }
  }
  return "decided";
}

/** The record ids a link field names (`[T-6a4f...](...)`), from its raw text so a link target counts too; each once. */
function linkedIds(header: Header, name: string): string[] {
  const ids = new Set<string>();
  for (const match of header.rawFields.get(name)?.matchAll(RECORD_IDS) ?? []) {
    const id = linkedIdOf(match[1]);
    if (id) {
      ids.add(id);
      if (ids.size >= LINKED_IDS_MAX) {
        break;
      }
    }
  }
  return [...ids];
}

/**
 * The record id a `Replaces` token names, read as its file's name is: a hex id with a slug after it is its short id,
 * and any other decision its whole name. A trailing `-` or `_` is the sentence's, not the name's.
 */
function linkedIdOf(token: string): string | null {
  let end = token.length;
  while (end > 2 && (token[end - 1] === "-" || token[end - 1] === "_")) {
    end -= 1;
  }
  const name = `${token.slice(0, end)}.md`;
  return recordIdOfFile(token.startsWith("T-") ? "task" : "decision", name);
}

/** A field's text, left out when it is empty or says there is nothing. */
function presentText(header: Header, name: string): string | undefined {
  const value = header.fields.get(name);
  return value && !NOTHING.test(value) ? value : undefined;
}

const monthNum = (word: string): number => MONTH_PREFIXES.indexOf(word.slice(0, 3).toLowerCase()) / 4 + 1;

/** Formats `(year, month, day)` as `YYYY-MM-DD` when it is a real day on the calendar, else null. */
function calendarDate(year: number, month: number, day: number): string | null {
  const date =
    year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= 31 ? new Date(Date.UTC(year, month - 1, day)) : null;
  const real =
    date !== null && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real
    ? `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
    : null;
}

/** First `YYYY-MM-DD` in a header value, else a word date (`24 Dec 2026`, `Dec 24, 2026`), else null. */
function dateOf(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const iso = ISO_DATE.exec(value);
  const dmy = iso ? null : WORD_DATE_DMY.exec(value);
  const mdy = iso || dmy ? null : WORD_DATE_MDY.exec(value);
  return iso
    ? calendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    : dmy
      ? calendarDate(Number(dmy[3]), monthNum(dmy[2]), Number(dmy[1]))
      : mdy
        ? calendarDate(Number(mdy[3]), monthNum(mdy[1]), Number(mdy[2]))
        : null;
}

/**
 * Day from a record file name (`D-1228-…`, `D-1216c-…`, 6/8-digit, `20xx-MM-DD`); any day past `refMs + 1d` is none.
 * Known limitation: a file edited or cloned afresh a year later can take the later year.
 */
function dateFromName(name: string, refMs: number): string | null {
  const m = FILE_DATE.exec(name);
  if (!m) {
    return null;
  }
  const cutoff = refMs + 86_400_000;
  if (m[1] || m[4] || m[7]) {
    const year = m[1] ? Number(m[1]) : m[4] ? Number(m[4]) : 2000 + Number(m[7]);
    const month = Number(m[2] ?? m[5] ?? m[8]);
    const day = Number(m[3] ?? m[6] ?? m[9]);
    const iso = calendarDate(year, month, day);
    return iso && Date.UTC(year, month - 1, day) <= cutoff ? iso : null;
  }
  const [month, day] = [Number(m[10]), Number(m[11])];
  const startYear = new Date(cutoff).getUTCFullYear();
  for (let year = startYear; year >= startYear - 1; year -= 1) {
    const iso = calendarDate(year, month, day);
    if (iso && Date.UTC(year, month - 1, day) <= cutoff) {
      return iso;
    }
  }
  return null;
}

/**
 * The item for one record, or null when `name` is not a record file of `kind`.
 * `file` is the record's path inside the repo, `division` its top folder.
 */
export function parseRecord(params: {
  kind: RecordKind;
  division: string;
  file: string;
  name: string;
  text: string;
  now?: number;
  stats?: { mtimeMs: number };
}): ParsedRecord | null {
  const { kind, division, file, name, text } = params;
  const id = recordIdOfFile(kind, name);
  if (!id) {
    return null;
  }
  const header = readHeader(text);
  const fields = header.fields;
  const refMs =
    params.now ??
    (params.stats && Number.isFinite(params.stats.mtimeMs) ? Math.min(Date.now(), params.stats.mtimeMs) : Date.now());
  const dateField = kind === "task" ? (fields.get("raised") ?? fields.get("date")) : fields.get("date");
  const item: ParsedRecord = {
    id,
    kind,
    title: header.title || id,
    status: kind === "task" ? statusOf(fields.get("status")) : decisionStatus(header),
    owner: (kind === "task" ? fields.get("owner") : fields.get("decided by")) || null,
    division,
    date: dateOf(dateField) ?? dateFromName(name, refMs),
    summary: header.summary,
    file,
  };
  const partOf = linkedIds(header, "part of")[0];
  const replaces = linkedIds(header, "replaces");
  const replacedBy = linkedIds(header, "replaced by");
  const waitsOn = presentText(header, "waits on");
  const blockedBy = presentText(header, "blocked by");
  return {
    ...item,
    ...(partOf ? { partOf } : {}),
    ...(waitsOn ? { waitsOn } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(replaces.length > 0 ? { replaces } : {}),
    ...(replacedBy.length > 0 ? { replacedBy } : {}),
  };
}

/** The patterns above, for the timing tests that prove each linear on a worst-case line (`parse.hostile.test.ts`). */
export const RECORD_PATTERNS_FOR_TEST = {
  ID_OF_FILE,
  HEADER,
  RECORD_IDS,
  ISO_DATE,
  WORD_DATE_DMY,
  WORD_DATE_MDY,
  FILE_DATE,
  STATUS_PHRASE,
  NOTHING,
  LINE_CHARS,
  PLAIN_TEXT_MAX_CHARS,
} as const;
