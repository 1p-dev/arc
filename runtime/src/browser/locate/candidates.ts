/**
 * The page's interactive elements as options a model can choose from, built
 * from the AI snapshot the managed browser already takes (private-repo/1p/plans/browser-locate/).
 * Each option carries its ref, its role, its own label and the text around it
 * (the nearest landmark, the row above it in a table, nearby text), because a
 * button named "Add to cart" means nothing without the product beside it.
 *
 * Pure. Measured by scripts/probes/browser-locate, which imports this module.
 */

import { VALUE_ROLES } from "../secret-fields.js";
import { INTERACTIVE_ROLES } from "../snapshot-roles.js";

export type LocateKind = "click" | "type" | "select";

export type LocateCandidate = {
  ref: string;
  role: string;
  label: string;
  /** Text near the element, from the closest ancestor that says something. */
  near: string;
  /** The nearest named landmark, region, form, row or list item. */
  section: string;
  /** In a table, the name of the row above this one. */
  after: string;
  /** Position in the page, for keeping page order. */
  order: number;
};

const CONTEXT_MIN = 8;
const CONTEXT_MAX = 110;
const LABEL_MAX = 90;

const KIND_ROLES: Partial<Record<LocateKind, ReadonlySet<string>>> = {
  type: new Set(["textbox", "searchbox", "combobox", "spinbutton"]),
  select: new Set(["combobox", "listbox"]),
};

const LANDMARKS = new Set([
  "banner",
  "navigation",
  "main",
  "contentinfo",
  "complementary",
  "region",
  "form",
  "search",
  "dialog",
  "row",
  "table",
  "list",
  "listitem",
  "article",
]);

type SnapshotNode = {
  role: string;
  name: string;
  inline: string;
  ref?: string;
  parent: SnapshotNode | null;
  children: SnapshotNode[];
  childText: string[];
  index: number;
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const unquote = (text: string): string => text.replace(/^"|"$/g, "");

/** The AI snapshot's indented `- role "name" [ref=e1]: text` lines as a tree. */
function parseSnapshot(text: string): SnapshotNode[] {
  const nodes: SnapshotNode[] = [];
  const stack: Array<{ node: SnapshotNode; depth: number }> = [];
  for (const raw of text.split("\n")) {
    const line = raw.match(/^(\s*)- (.*)$/);
    if (!line) {
      continue;
    }
    const depth = line[1].length / 2;
    let body = line[2];
    // A line Playwright had to quote as YAML because its name holds a colon:
    // 'link "a: b" [ref=e1]', or with children, 'link "a: b" [ref=e1]':.
    // Missing the second form dropped the benchmark's hostile link (2026-11-02).
    const quoted = body.match(/^'(.*)'(:?)$/);
    if (quoted) {
      body = `${quoted[1].replace(/''/g, "'")}${quoted[2]}`;
    }
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]?.node ?? null;
    if (body.startsWith("/")) {
      continue; // `/url:` and `/placeholder:` are attributes, not nodes
    }
    const textLine = body.match(/^text:\s*(.*)$/);
    if (textLine) {
      parent?.childText.push(squash(unquote(textLine[1])));
      continue;
    }
    const parts = body.match(/^([a-zA-Z]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*?)(?::\s*(.*))?$/);
    if (!parts) {
      continue;
    }
    const [, role, name, attrs, inline] = parts;
    const node: SnapshotNode = {
      role: role.toLowerCase(),
      name: name ? squash(name) : "",
      inline: inline && !inline.endsWith(":") ? squash(unquote(inline)) : "",
      ref: attrs.match(/\[ref=([^\]]+)\]/)?.[1],
      parent,
      children: [],
      childText: [],
      index: nodes.length,
    };
    parent?.children.push(node);
    nodes.push(node);
    stack.push({ node, depth });
  }
  return nodes;
}

/** Synthetic state markers added by `goal/view.ts` (`structuralValues`), safe to keep on field labels. */
const STRUCTURAL_VALUE_MARKERS: ReadonlySet<string> = new Set(["(filled)", "(empty)"]);

function ownLabel(node: SnapshotNode): string {
  if (VALUE_ROLES.has(node.role)) {
    // Never fold an input field's inline value or child `- text:` value into its locate label or
    // `Closest:` entry, even if an upstream caller skipped snapshot masking.
    const marker = STRUCTURAL_VALUE_MARKERS.has(node.inline) ? node.inline : "";
    return squash([node.name, marker].filter(Boolean).join(" "));
  }
  const parts = [node.name, node.inline, ...node.childText].filter(Boolean);
  return squash(parts.filter((part, index) => parts.indexOf(part) === index).join(" "));
}

function subtreeParts(node: SnapshotNode, skip: SnapshotNode, out: string[]): string[] {
  if (node === skip) {
    return out;
  }
  if (VALUE_ROLES.has(node.role)) {
    // Never pull an input field's typed value or child text into a sibling control's `near:` context.
    if (node.name) {
      out.push(node.name);
    }
    return out;
  }
  out.push(node.name || node.inline, ...node.childText);
  for (const child of node.children) {
    subtreeParts(child, skip, out);
  }
  return out;
}

/** The subtree's text without the element itself, its own label, or repeats. */
function subtreeText(node: SnapshotNode, skip: SnapshotNode): string {
  const own = new Set(
    VALUE_ROLES.has(skip.role)
      ? [skip.name].filter(Boolean)
      : [skip.name, skip.inline, ...skip.childText].filter(Boolean),
  );
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of subtreeParts(node, skip, [])) {
    if (!part || own.has(part) || seen.has(part)) {
      continue;
    }
    seen.add(part);
    kept.push(part);
  }
  return squash(kept.join(" "));
}

function describe(node: SnapshotNode): Pick<LocateCandidate, "near" | "section" | "after"> {
  let near = "";
  for (let up = node.parent; up; up = up.parent) {
    const text = subtreeText(up, node);
    if (text.length >= CONTEXT_MIN) {
      near = clip(text, CONTEXT_MAX);
      break;
    }
  }
  let section = "";
  for (let up = node.parent; up && !section; up = up.parent) {
    if (LANDMARKS.has(up.role) && up.name) {
      section = `${up.role} "${clip(up.name, 60)}"`;
    }
  }
  // In a table the row above often says what this row is about: Hacker News
  // puts a story's title and its comments link in separate rows.
  let after = "";
  for (let up = node.parent; up; up = up.parent) {
    if (up.role !== "row") {
      continue;
    }
    const siblings = up.parent?.children ?? [];
    const previous = siblings
      .slice(0, siblings.indexOf(up))
      .toReversed()
      .find((sibling) => sibling.role === "row" && sibling.name);
    after = previous ? clip(previous.name, 70) : "";
    break;
  }
  return { near, section, after };
}

/** Every interactive element in the snapshot that carries a ref. */
export function buildLocateCandidates(snapshot: string): LocateCandidate[] {
  const out: LocateCandidate[] = [];
  for (const node of parseSnapshot(snapshot)) {
    if (!node.ref || !INTERACTIVE_ROLES.has(node.role)) {
      continue;
    }
    out.push({
      ref: node.ref,
      role: node.role,
      label: clip(ownLabel(node), LABEL_MAX),
      ...describe(node),
      order: node.index,
    });
  }
  return out;
}

/** Whether an element can take the action: only text fields take typing. */
export function fitsKind(candidate: LocateCandidate, kind: LocateKind): boolean {
  return KIND_ROLES[kind]?.has(candidate.role) ?? true;
}

/** The option as the model reads it. */
export function optionLine(candidate: LocateCandidate): string {
  return [
    `${candidate.role} "${candidate.label}"`,
    candidate.section && `in ${candidate.section}`,
    candidate.after && `below row "${candidate.after}"`,
    candidate.near && `near: ${candidate.near}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
