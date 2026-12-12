/**
 * What the loop makes of a snapshot before a model reads it, and the small
 * facts it keeps about a page. Pure.
 */

import {
  blockTextValue,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  MASKED_VALUE,
  parseSnapshotValueLine,
} from "../secret-fields.js";

const TYPING_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);
/** Roles that can also hold what was typed (an editable combobox); their options, when they print some, are the page's own. */
const CHOOSING_ROLES = new Set(["combobox", "listbox"]);
const BARE_FIELD = /^(\s*- )('?)([a-z]+)\b.*?\[ref=[^\]]+\](?:\s*\[[^\]]+\])*'?$/;

/**
 * Each typing field's value replaced by `(filled)` or `(empty)`, so a typed
 * password never goes to the decision model (Frank's ruling, 2026-11-13). The
 * edit is on the line's role, never a text match for a value the agent gave.
 * A masked value from the extension counts as filled.
 */
export function structuralValues(snapshot: string): string {
  const lines = snapshot.split("\n");
  const blocksByIndex = new Map(
    findSnapshotFieldBlocks(snapshot)
      .filter((block) => block.isBlock)
      .map((block) => [block.index, block]),
  );
  const dropped = new Set<number>();
  const out: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (dropped.has(index)) {
      continue;
    }
    const line = lines[index];
    const block = blocksByIndex.get(index);
    if (block) {
      const textVal = blockTextValue(block);
      if (TYPING_ROLES.has(block.role)) {
        for (const child of block.children) {
          dropped.add(child.index);
        }
        out.push(`${block.indent}- ${block.key}: ${textVal !== null ? "(filled)" : "(empty)"}`);
        continue;
      }
      if (CHOOSING_ROLES.has(block.role) && textVal !== null) {
        for (const child of block.children) {
          if (child.kind === "text") {
            dropped.add(child.index);
          }
        }
        out.push(`${block.indent}- ${block.key}: (filled)`);
        continue;
      }
      out.push(line);
      continue;
    }
    const parsed = parseSnapshotValueLine(line, index);
    if (!parsed) {
      // An empty field prints no colon at all: `- textbox "Email" [ref=e3]`.
      const bare = BARE_FIELD.exec(line);
      out.push(bare && TYPING_ROLES.has(bare[3]) ? `${line}: (empty)` : line);
      continue;
    }
    if (CHOOSING_ROLES.has(parsed.role) && parsed.value !== null) {
      out.push(`${parsed.indent}- ${parsed.key}: ${parsed.value.trim() !== "" ? "(filled)" : "(empty)"}`);
      continue;
    }
    if (!TYPING_ROLES.has(parsed.role)) {
      out.push(line);
      continue;
    }
    out.push(
      `${parsed.indent}- ${parsed.key}: ${parsed.value !== null && parsed.value.trim() !== "" ? "(filled)" : "(empty)"}`,
    );
  }

  return out.join("\n");
}

/** A value Playwright quoted for YAML, as the text it holds. */
const unquoted = (value: string): string =>
  /^(["']).*\1$/s.test(value) && value.length >= 2 ? value.slice(1, -1) : value;

/**
 * Whether the field a ref names already holds exactly this text, on the snapshot's raw value. A secret
 * field's value is `[masked]` there, so it never equals the text and is typed again. Never true for an
 * empty text.
 */
export function fieldHolds(snapshot: string, ref: string, text: string): boolean {
  const wanted = text.trim();
  if (wanted === "") {
    return false;
  }
  const value = findSnapshotValueLines(snapshot)
    .find((line) => line.ref === ref)
    ?.value?.trim();
  return value !== undefined && value !== MASKED_VALUE && (value === wanted || unquoted(value) === wanted);
}

const REF_IN_LINE = /\[ref=((?:f\d+)?e\d+)\]/g;

/** What a line is, without its ref, flags or value: `textbox "Passwort"`. */
const signatureOf = (key: string): string =>
  key
    .replace(/^'/, "")
    .replace(/\s*\[[^\]]*\]/g, "")
    .replace(/'$/, "")
    .trim();

/**
 * Each ref in the snapshot and the line it names, so that a ref the page
 * renumbered after the loop typed into it is told from the field it was.
 */
export function refSignatures(snapshot: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [index, line] of snapshot.split("\n").entries()) {
    const parsed = parseSnapshotValueLine(line, index);
    if (parsed) {
      out.set(parsed.ref, signatureOf(parsed.key));
      continue;
    }
    // An empty field prints no value, and a link prints its target underneath.
    const refs = [...line.matchAll(REF_IN_LINE)];
    const own = refs.at(-1)?.[1];
    const head = /^\s*- (.*?)(?::\s*)?$/.exec(line)?.[1];
    if (own && head) {
      out.set(own, signatureOf(head));
    }
  }
  return out;
}

const hash = (text: string): number => {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) {
    h = (h * 31 + text.charCodeAt(i)) | 0;
  }
  return h;
};

/** The address and a hash of the page's structure with values as `(filled)`/`(empty)`: whether a click moved the page. */
export function fingerprint(url: string, snapshot: string): string {
  return `${url}#${hash(structuralValues(snapshot))}`;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** Whether a page's address is a web page the loop may work on. */
export function isWebAddress(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Hosts a call may work on: the page it starts on, and the sites it names
 * (a named site includes its subdomains).
 */
export function hostAllowed(host: string, startHost: string, sites: readonly string[]): boolean {
  if (host === "") {
    return false;
  }
  if (host === startHost) {
    return true;
  }
  return sites.some((site) => host === site || host.endsWith(`.${site}`));
}

/** `button "Continue"`, the way a step line names an element, without a value marker. */
export function labelOf(candidate: { role: string; label: string }): string {
  return `${candidate.role} "${candidate.label.replace(/\s*\((?:filled|empty)\)$/, "")}"`;
}
