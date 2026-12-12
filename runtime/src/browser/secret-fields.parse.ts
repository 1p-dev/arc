// Parsing and pure value-derivation helpers for browser accessibility snapshots
// (see ./secret-fields.ts). Pure: no browser I/O, no side effects.

/** What the browser and extension print in place of a secret field's value or value-derived text. */
export const MASKED_VALUE = "[masked]";

/** The roles whose line can carry what a person entered. */
export const VALUE_ROLES: ReadonlySet<string> = new Set(["textbox", "searchbox", "spinbutton", "combobox", "listbox"]);

export type SnapshotValueLine = {
  /** Index into the snapshot's lines. */
  index: number;
  indent: string;
  /** The key exactly as Playwright rendered it, without the leading "- ". */
  key: string;
  role: string;
  /** The node's own ref: `e13`, or `f1e3` inside a frame. */
  ref: string;
  /** The value as Playwright rendered it, or null for a block with no text value. */
  value: string | null;
};

export type SnapshotFieldChild = {
  index: number;
  indent: string;
  kind: "text" | "prop" | "other";
  /** For `prop`: the property name after `/` (for example `placeholder`). */
  propName?: string;
  /** Unquoted text for `text` and `prop` lines, or raw line body for `other`. */
  text: string;
};

export type SnapshotFieldBlock = {
  index: number;
  indent: string;
  /** The key exactly as Playwright rendered it, without the leading "- " and without trailing ":". */
  key: string;
  role: string;
  ref: string;
  /** Accessible name inside quotes in `key`, unescaped, or null if unnamed. */
  name: string | null;
  /** Inline value after `: `, or null for a block or bare line. */
  value: string | null;
  /** Whether the line ended with `:` (a YAML block with indented children). */
  isBlock: boolean;
  /** Child lines strictly more indented than `indent` under a block line. */
  children: SnapshotFieldChild[];
};

const REF_PATTERN = /\[ref=((?:f\d+)?e\d+)\]/gi;

/** The node's own ref is the last one in the key: a `[ref=` inside an accessible name comes before it. */
function lastRefIn(key: string): string | null {
  REF_PATTERN.lastIndex = 0;
  let found: string | null = null;
  for (;;) {
    const match = REF_PATTERN.exec(key);
    if (!match) {
      return found;
    }
    found = match[1];
  }
}

/** Strip YAML outer single quotes on a key (`'...'` with `''` for `'`). */
function unwrapSingleQuotedKey(key: string): { inner: string; wasQuoted: boolean } {
  if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    return { inner: key.slice(1, -1).replace(/''/g, "'"), wasQuoted: true };
  }
  return { inner: key, wasQuoted: false };
}

/** Strip YAML scalar quoting on a value (`"..."` or `'...'`) to recover the raw string. */
export function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

const KEY_NAME_PATTERN = /^([A-Za-z]+ )(?:"((?:[^"\\]|\\.)*)"|\/((?:[^/\\]|\\.)*)\/)([\s\S]*)$/;

/** Extract the accessible name from a Playwright snapshot key, or null when unnamed. */
export function extractKeyName(key: string): string | null {
  const { inner } = unwrapSingleQuotedKey(key);
  const match = KEY_NAME_PATTERN.exec(inner);
  if (!match) {
    return null;
  }
  if (match[2] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(`"${match[2]}"`);
      return typeof parsed === "string" ? parsed : match[2];
    } catch {
      return match[2];
    }
  }
  return match[3] ?? null;
}

/** Replace the accessible name inside a Playwright snapshot key with `replacement`, keeping role, flags and ref. */
export function rewriteKeyName(key: string, replacement: string): string {
  const { inner, wasQuoted } = unwrapSingleQuotedKey(key);
  const match = KEY_NAME_PATTERN.exec(inner);
  if (!match) {
    return key;
  }
  const rebuilt = `${match[1]}${JSON.stringify(replacement)}${match[4]}`;
  const needsQuotes = rebuilt.includes(": ") || rebuilt.endsWith(":") || rebuilt.startsWith("'");
  if (needsQuotes || (wasQuoted && rebuilt.includes(":"))) {
    return `'${rebuilt.replace(/'/g, "''")}'`;
  }
  return rebuilt;
}

/**
 * Whether `candidateText` (an accessible name, description, or placeholder) carries text
 * derived from `rawValue`. Pure mirror of the in-page check in `inspectSecretFieldInPage`:
 * catches exact matches, full inclusion (len >= 4), and any >= 6-char prefix, suffix,
 * sliding-window slice, or whitespace/dash-collapsed prefix without matching static labels.
 */
export function containsValueDerivedText(candidateText: string | undefined, rawValue: string | undefined): boolean {
  if (!candidateText || !rawValue) {
    return false;
  }
  const val = rawValue.replace(/\s+/g, " ").trim().toLowerCase();
  const text = candidateText.replace(/\s+/g, " ").trim().toLowerCase();
  if (!val || !text) {
    return false;
  }
  if (text === val) {
    return true;
  }
  if (val.length >= 4 && text.includes(val)) {
    return true;
  }
  if (val.length >= 6) {
    if (text.includes(val.slice(0, 6)) || text.includes(val.slice(-6))) {
      return true;
    }
    for (let i = 3; i <= val.length - 6; i += 3) {
      if (text.includes(val.slice(i, i + 6))) {
        return true;
      }
    }
    const compactVal = val.replace(/[\s-]+/g, "");
    const compactText = text.replace(/[\s-]+/g, "");
    if (compactVal.length >= 6 && compactText.includes(compactVal.slice(0, 6))) {
      return true;
    }
  }
  return false;
}

/**
 * Scrub typed text from an action error message (for example Playwright's Call log)
 * so a failed `type` or `fill` never echoes a typed secret back to the caller.
 */
export function scrubTypedText(message: string, values: readonly string[]): string {
  let out = message;
  for (const raw of values) {
    if (!raw) {
      continue;
    }
    if (raw.length >= 4) {
      out = out.replaceAll(raw, MASKED_VALUE);
      const escaped = JSON.stringify(raw).slice(1, -1);
      if (escaped !== raw) {
        out = out.replaceAll(escaped, MASKED_VALUE);
      }
    } else {
      out = out.replaceAll(`"${raw}"`, `"${MASKED_VALUE}"`).replaceAll(`'${raw}'`, `'${MASKED_VALUE}'`);
    }
  }
  return out;
}

/**
 * Split one snapshot line into its key and inline value, recognise it as a block
 * whose children carry the value, or recognise a bare value-role line with no colon.
 */
function parseFieldHeader(
  line: string,
  index: number,
  includeBare: boolean,
): Omit<SnapshotFieldBlock, "children"> | null {
  const opening = /^(\s*)- (.*)$/.exec(line);
  if (!opening) {
    return null;
  }
  const indent = opening[1];
  const rest = opening[2];

  let key: string;
  let value: string | null = null;
  let isBlock = false;
  if (rest.startsWith("'")) {
    let from = 1;
    let foundClose = -1;
    for (;;) {
      const close = rest.indexOf("'", from);
      if (close === -1) {
        return null;
      }
      if (rest[close + 1] === "'") {
        from = close + 2;
        continue;
      }
      foundClose = close;
      break;
    }
    key = rest.slice(0, foundClose + 1);
    const after = rest.slice(foundClose + 1);
    if (after === ":") {
      isBlock = true;
    } else if (after.startsWith(": ")) {
      value = after.slice(2);
    } else if (after === "" && includeBare) {
      value = null;
    } else {
      return null;
    }
  } else {
    const separator = rest.indexOf(": ");
    if (separator !== -1) {
      key = rest.slice(0, separator);
      value = rest.slice(separator + 2);
    } else if (rest.endsWith(":")) {
      key = rest.slice(0, -1);
      isBlock = true;
    } else if (includeBare) {
      key = rest;
      value = null;
    } else {
      return null;
    }
  }

  const role = /^'?([A-Za-z]+)/.exec(key)?.[1]?.toLowerCase() ?? "";
  if (!VALUE_ROLES.has(role)) {
    return null;
  }
  const ref = lastRefIn(key);
  if (!ref) {
    return null;
  }
  return { index, indent, key, role, ref, name: extractKeyName(key), value, isBlock };
}

/**
 * Split one snapshot line into its key and inline value, or recognise it as a
 * block whose children carry the value. Playwright single-quotes a key that
 * would hold `": "` or end in a colon, so an unquoted key never holds the
 * separator and a quoted key ends at its own closing quote. Only lines of the
 * value roles with a ref are returned.
 */
export function parseSnapshotValueLine(line: string, index = 0): SnapshotValueLine | null {
  const parsed = parseFieldHeader(line, index, false);
  if (!parsed) {
    return null;
  }
  return {
    index: parsed.index,
    indent: parsed.indent,
    key: parsed.key,
    role: parsed.role,
    ref: parsed.ref,
    value: parsed.value,
  };
}

/** Parse every value-role element with a ref, including block children and bare named lines. */
export function findSnapshotFieldBlocks(snapshot: string): SnapshotFieldBlock[] {
  const out: SnapshotFieldBlock[] = [];
  const lines = snapshot.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const header = parseFieldHeader(lines[i], i, true);
    if (!header) {
      continue;
    }
    const children: SnapshotFieldChild[] = [];
    if (header.isBlock) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const childLine = lines[j];
        if (childLine.trim() === "") {
          break;
        }
        const childIndent = /^(\s*)/.exec(childLine)?.[1] ?? "";
        if (childIndent.length <= header.indent.length) {
          break;
        }
        const item = /^(\s*)- (.*)$/.exec(childLine);
        if (!item) {
          children.push({ index: j, indent: childIndent, kind: "other", text: childLine.trim() });
          continue;
        }
        const [, itemIndent, body] = item;
        const prop = /^\/([A-Za-z0-9_-]+):\s*(.*)$/.exec(body);
        if (prop) {
          children.push({
            index: j,
            indent: itemIndent,
            kind: "prop",
            propName: prop[1],
            text: unquoteYamlValue(prop[2]),
          });
          continue;
        }
        const textChild = /^text:\s*(.*)$/.exec(body);
        if (textChild) {
          children.push({
            index: j,
            indent: itemIndent,
            kind: "text",
            text: unquoteYamlValue(textChild[1]),
          });
          continue;
        }
        children.push({ index: j, indent: itemIndent, kind: "other", text: body });
      }
    }
    out.push({ ...header, children });
  }
  return out;
}

/** Combined text carried by a block's `- text:` children, or null if none is non-empty. */
export function blockTextValue(block: SnapshotFieldBlock): string | null {
  const parts = block.children
    .filter((child) => child.kind === "text" && child.text.trim() !== "")
    .map((child) => child.text);
  return parts.length > 0 ? parts.join("\n") : null;
}

/** Every line of a snapshot that carries an entered value (inline or as block `- text:` children). */
export function findSnapshotValueLines(snapshot: string): SnapshotValueLine[] {
  const out: SnapshotValueLine[] = [];
  for (const block of findSnapshotFieldBlocks(snapshot)) {
    if (!block.isBlock && block.value === null) {
      continue;
    }
    const value = block.isBlock ? blockTextValue(block) : block.value;
    out.push({
      index: block.index,
      indent: block.indent,
      key: block.key,
      role: block.role,
      ref: block.ref,
      value,
    });
  }
  return out;
}
