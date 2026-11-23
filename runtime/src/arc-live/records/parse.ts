/**
 * One filed record of an arc's record repo (a `tasks/T-*.md` or a
 * `decisions/D-*.md` file) read into the item `arc.records.list` answers. Only
 * the record's own header lines are read: the first `# ` line, the bold
 * `**Field:**` lines (and the `- **Field:**` bullets a decision repeats them
 * in) before the first `## ` heading, and the first paragraph of the body.
 *
 * Lenient by design: a record is written by people and agents, so a missing
 * or odd header is a missing field (null or absent), never a failure. Pure:
 * the walk (`walk.ts`) hands it the text.
 */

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
  replaces?: string;
  replacedBy?: string;
};

/** About how long a summary is: the first paragraph, cut at a word near this. */
export const RECORD_SUMMARY_CHARS = 200;
/** A header field's text is cut at this, so one long line cannot fill an answer. */
const FIELD_CHARS = 300;

const ID_OF_FILE = { task: /^(T-[0-9a-f]{6,})(?:-.*)?\.md$/, decision: /^(D-[0-9a-f]{6,})(?:-.*)?\.md$/ } as const;
const HEADER = /^(?:[-*]\s+)?\*\*([^*\n]{1,60}?):\*\*\s*(.*)$/;
const RECORD_ID = /\b([TD]-[0-9a-f]{6,})\b/;
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})\b/;
/** A "Waits on" or "Blocked by" that says there is nothing to wait for. */
const NOTHING = /^(nothing|none|no one|nobody|n\/a|-)\.?$/i;
/** Header words a decision uses when it is still a question. */
const OPEN_DECISION_FIELDS = new Set(["until decided", "answered, not yet resolved", "decides"]);

/** The record id a file name carries, or null for a file that is not a record of `kind`. */
export function recordIdOfFile(kind: RecordKind, name: string): string | null {
  return ID_OF_FILE[kind].exec(name)?.[1] ?? null;
}

/** Markdown links to their text, emphasis and code marks dropped, white space folded. */
export function plainText(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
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

/** The title, the first value of each header field (lower-cased name), and the first body paragraph. */
function readHeader(text: string): Header {
  const fields = new Map<string, string>();
  const rawFields = new Map<string, string>();
  let title = "";
  let summary = "";
  let paragraph: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!title && line.startsWith("# ")) {
      title = plainText(line.slice(2));
      continue;
    }
    if (line.startsWith("## ")) {
      break;
    }
    const header = HEADER.exec(line);
    if (header && paragraph.length === 0) {
      const name = header[1].trim().toLowerCase();
      if (!fields.has(name)) {
        rawFields.set(name, header[2]);
        fields.set(name, cut(plainText(header[2]), FIELD_CHARS));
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
  }
  summary = cut(plainText(paragraph.join(" ")), RECORD_SUMMARY_CHARS);
  return { fields, rawFields, title, summary };
}

/** The first word of a task's status line (`active (queued behind T-...)` is `active`), lower case. */
function taskStatus(value: string | undefined): string | null {
  const word = value?.match(/^[A-Za-z][A-Za-z-]*/)?.[0];
  return word ? word.toLowerCase() : null;
}

function decisionStatus(header: Header): string {
  const stated = taskStatus(header.fields.get("status"));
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

/** The record id a link field names (`[T-6a4f...](...)`), from its raw text so a link target counts too. */
function linkedId(header: Header, name: string): string | undefined {
  return header.rawFields.get(name)?.match(RECORD_ID)?.[1];
}

/** A field's text, left out when it is empty or says there is nothing. */
function presentText(header: Header, name: string): string | undefined {
  const value = header.fields.get(name);
  return value && !NOTHING.test(value) ? value : undefined;
}

function dateOf(value: string | undefined): string | null {
  return value?.match(ISO_DATE)?.[1] ?? null;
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
}): ParsedRecord | null {
  const { kind, division, file, name, text } = params;
  const id = recordIdOfFile(kind, name);
  if (!id) {
    return null;
  }
  const header = readHeader(text);
  const fields = header.fields;
  const item: ParsedRecord = {
    id,
    kind,
    title: header.title || id,
    status: kind === "task" ? taskStatus(fields.get("status")) : decisionStatus(header),
    owner: (kind === "task" ? fields.get("owner") : fields.get("decided by")) || null,
    division,
    date: dateOf(kind === "task" ? (fields.get("raised") ?? fields.get("date")) : fields.get("date")),
    summary: header.summary,
    file,
  };
  const partOf = linkedId(header, "part of");
  const replaces = linkedId(header, "replaces");
  const replacedBy = linkedId(header, "replaced by");
  const waitsOn = presentText(header, "waits on");
  const blockedBy = presentText(header, "blocked by");
  return {
    ...item,
    ...(partOf ? { partOf } : {}),
    ...(waitsOn ? { waitsOn } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    ...(replaces ? { replaces } : {}),
    ...(replacedBy ? { replacedBy } : {}),
  };
}
