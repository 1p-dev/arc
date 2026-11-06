#!/usr/bin/env node
/**
 * Write the `ui-cards` skill (`assets/skills/ui-cards/SKILL.md`) from what it
 * teaches, so it cannot drift from what the renderer draws and the validator
 * accepts (private-repo/1p/plans/ui-cards/sections/05-teaching-agents.md, section 3).
 *
 *   node --import tsx scripts/generate-ui-cards-skill.ts --write   (pnpm ui-cards:skill:gen)
 *   node --import tsx scripts/generate-ui-cards-skill.ts --check   (pnpm ui-cards:skill:check)
 *
 * Owners this reads, so that nothing in the skill is a copy:
 *   - the canon catalogue (`src/canon/a2ui-chat-catalogue.mjs`): every
 *     component with its props, required marks, enums and list caps, the
 *     record-list shapes, the tones, icons and functions, the id and
 *     action-name patterns, the reserved actions and icons, the link and media
 *     protocols, and the limits;
 *   - the tools: `ui_show` and `ui_update` by their exported names and input
 *     schemas, the patch cap and the located-error cap.
 *
 * Everything that is not data is hand-written in `ui-cards-skill.prose.md.tmpl`
 * beside this file: the skill's text with a `{{slot}}` wherever a fact goes,
 * then, below a marker line, the limit phrases and the few prop notes for
 * shapes the canon checks in code rather than holds as data. The generator
 * stops on anything it cannot place exactly (see that file's notes), because
 * a skill with a silent hole teaches a model the wrong card.
 *
 * `renderUiCardsSkill` is pure: the sources go in, the skill's bytes come out.
 * `src/agents/skills/ui-cards-skill.generated.test.ts` pins the committed file
 * to it byte for byte, and `ui-cards-skill.parity.test.ts` checks what it says
 * against the canon and the real tools.
 *
 * The skill is for composing a card from components when no a2ui recipe is
 * close (DECISIONS 60). A recipe is a finished card `ui_show` hands out by
 * name (`ui-cards/recipes`), so no recipe is a source here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UI_SHOW_TOOL_NAME, UI_UPDATE_TOOL_NAME, UiShowInput } from "../src/agents/tools/ui-show.js";
import { UiUpdateInput } from "../src/agents/tools/ui-update.js";
import * as catalogue from "../src/canon/a2ui-chat-catalogue.mjs";
import { MAX_UI_UPDATE_PATCHES } from "../src/ui-cards/build.js";
import { MAX_LOCATED_ERRORS } from "../src/ui-cards/validate.js";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const UI_CARDS_SKILL_PATH = "assets/skills/ui-cards/SKILL.md";
export const UI_CARDS_SKILL_PROSE_PATH = "scripts/ui-cards-skill.prose.md.tmpl";

/** The line that ends the skill's text in the prose file; the generator's notes follow it. */
export const PROSE_END_MARKER =
  "<!-- ui-cards-skill: the skill ends above this line; what follows is for the generator and its readers -->";

type PropLike = {
  readonly kind: string;
  readonly required?: boolean;
  readonly enum?: readonly string[];
  readonly max?: number;
  readonly bindable?: boolean;
  /** A record field that is a record of its own (a tab's badge). */
  readonly fields?: Readonly<Record<string, PropLike>>;
};

/** The canon's facts the skill states: the catalogue module's own exports, or a test's altered copy of them. */
export type UiCardsCanon = {
  A2UI_VERSION: string;
  COMPONENTS: Readonly<Record<string, { readonly props: Readonly<Record<string, PropLike>> }>>;
  RECORD_FIELDS: Readonly<Record<string, Readonly<Record<string, PropLike>>>>;
  TONES: readonly string[];
  ICONS: readonly string[];
  RESERVED_ICONS: readonly string[];
  FUNCTIONS: readonly string[];
  /** An object of numbers; typed loosely because the `.d.mts` declares it as an interface. */
  LIMITS: object;
  ID_PATTERN: RegExp;
  ACTION_NAME_PATTERN: RegExp;
  DISMISS_ACTION: string;
  REOPEN_ACTION: string;
  RESERVED_ACTIONS: readonly string[];
  LINK_PROTOCOLS: readonly string[];
  MEDIA_PROTOCOLS: readonly string[];
  /** The most points a Chart draws, by kind (DECISIONS 92): the component line prints only the line's, the larger. */
  CHART_MAX_POINTS: Readonly<{ bar: number; line: number }>;
  /** The most files a ChoicePicker with `displayStyle: "files"` offers. */
  FILE_CHIPS_MAX: number;
};

type ToolSchema = {
  readonly required: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
};

export type UiCardsSkillSources = {
  prose: string;
  canon: UiCardsCanon;
  tools: {
    show: { name: string; input: ToolSchema };
    update: { name: string; input: ToolSchema };
    maxPatches: number;
    maxErrors: number;
  };
};

/** The sources as they ship. */
export function loadUiCardsSkillSources(runtimeRoot: string = RUNTIME_ROOT): UiCardsSkillSources {
  return {
    prose: fs.readFileSync(path.join(runtimeRoot, UI_CARDS_SKILL_PROSE_PATH), "utf8"),
    canon: catalogue,
    tools: {
      show: { name: UI_SHOW_TOOL_NAME, input: UiShowInput },
      update: { name: UI_UPDATE_TOOL_NAME, input: UiUpdateInput },
      maxPatches: MAX_UI_UPDATE_PATCHES,
      maxErrors: MAX_LOCATED_ERRORS,
    },
  };
}

class SkillSourceError extends Error {
  constructor(message: string) {
    super(`ui-cards skill: ${message}`);
    this.name = "SkillSourceError";
  }
}

/** "a, b and c", the way the skill's sentences list things. */
function listPhrase(items: readonly string[], last = "and"): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;
}

function sameList(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return !!left && left.length === right.length && left.every((item, index) => item === right[index]);
}

/** `name { a, b?, c? }`: the tool's parameters in schema order, optional ones marked. */
function signature(name: string, input: ToolSchema): string {
  const params = Object.keys(input.properties).map((key) => (input.required.includes(key) ? key : `${key}?`));
  return `${name} { ${params.join(", ")} }`;
}

/** `{ op: "set" | "merge", path, value? }` from the patch item schema. */
function patchShape(input: ToolSchema): string {
  const items = (input.properties.patches as { items?: ToolSchema } | undefined)?.items;
  if (!items) {
    throw new SkillSourceError("ui_update's schema has no patches items");
  }
  const fields = Object.entries(items.properties).map(([key, schema]) => {
    const values = (schema as { enum?: readonly string[] }).enum;
    const name = items.required.includes(key) ? key : `${key}?`;
    return values ? `${name}: ${values.map((value) => JSON.stringify(value)).join(" | ")}` : name;
  });
  return `{ ${fields.join(", ")} }`;
}

/** The longest name a length-capped pattern accepts, found by asking it. */
function maxChars(pattern: RegExp, what: string): number {
  const accepts = (length: number) => pattern.test(`a${"b".repeat(length - 1)}`);
  if (!accepts(1)) {
    throw new SkillSourceError(`${what} refuses "a", so its length cannot be read from it`);
  }
  let length = 1;
  while (accepts(length + 1)) {
    length += 1;
    if (length > 4096) {
      throw new SkillSourceError(`${what} has no length cap the skill could state`);
    }
  }
  return length;
}

/** The reserved icons as families: each icon whose name holds no earlier family's name starts one. */
function iconFamilies(icons: readonly string[]): string[] {
  const families: string[] = [];
  for (const icon of icons) {
    if (!families.some((family) => icon.includes(family))) {
      families.push(icon);
    }
  }
  return families;
}

/** `ui_response`, `dismiss`, `reopen` and names starting `__`: the reserved names, a trailing `*` read as a prefix. */
function reservedActions(names: readonly string[]): string {
  const exact = names.filter((name) => !name.endsWith("*")).map((name) => `\`${name}\``);
  const prefixes = names.filter((name) => name.endsWith("*")).map((name) => `names starting \`${name.slice(0, -1)}\``);
  return listPhrase([...exact, ...prefixes]);
}

export type UiCardsSkillProseNotes = { limits: Map<string, string>; props: Map<string, string> };

/** The skill's text and the generator's notes, split at the marker. */
export function readUiCardsSkillProse(prose: string): { skeleton: string; notes: UiCardsSkillProseNotes } {
  const at = prose.indexOf(`\n${PROSE_END_MARKER}\n`);
  if (at === -1) {
    throw new SkillSourceError(`the prose file has no marker line: ${PROSE_END_MARKER}`);
  }
  const skeleton = `${prose.slice(0, at).replace(/\s+$/, "")}\n`;
  const tail = prose.slice(at + PROSE_END_MARKER.length + 2);
  const notes: UiCardsSkillProseNotes = { limits: new Map(), props: new Map() };
  let heading = "";
  for (const line of tail.split("\n")) {
    if (line.startsWith("## ")) {
      heading = line.slice(3).trim();
      continue;
    }
    const item = line.match(/^- `([^`]+)`: (.+)$/);
    if (!item) {
      continue;
    }
    const [, key = "", text = ""] = item;
    const into = heading === "Limits" ? notes.limits : heading === "Prop notes" ? notes.props : undefined;
    if (!into) {
      throw new SkillSourceError(`a note under "## ${heading}" belongs to no list the generator reads: ${line}`);
    }
    if (into.has(key)) {
      throw new SkillSourceError(`two notes for ${key}`);
    }
    into.set(key, text);
  }
  return { skeleton, notes };
}

/** `{a, b?}` from a field table. */
function fieldsShape(fields: Readonly<Record<string, PropLike>>): string {
  return `{${Object.entries(fields)
    .map(([field, spec]) => (spec.required ? field : `${field}?`))
    .join(", ")}}`;
}

/**
 * `[{a, b?}]` from a record list's field table, then the values of any enum field the skill does not list elsewhere,
 * then the shape of any field that is a record of its own (`badge {label, tone?}`).
 */
function recordShape(fields: Readonly<Record<string, PropLike>>, shared: ReadonlyArray<readonly string[]>): string {
  const entries = Object.entries(fields);
  const shape = `[${fieldsShape(fields)}]`;
  const values = entries
    .filter(([, spec]) => spec.kind === "enum" && !shared.some((list) => sameList(spec.enum, list)))
    .map(([field, spec]) => `${field} ${listPhrase(spec.enum ?? [], "or")}`);
  const records = entries.flatMap(([field, spec]) => (spec.fields ? [`${field} ${fieldsShape(spec.fields)}`] : []));
  return [shape, ...values, ...records].join(", ");
}

function renderComponents(canon: UiCardsCanon, notes: Map<string, string>): { common: string; list: string } {
  const names = Object.keys(canon.COMPONENTS);
  const propsOf = (name: string) => canon.COMPONENTS[name]?.props ?? {};
  const common = Object.keys(propsOf(names[0] ?? "")).filter((prop) => names.every((name) => prop in propsOf(name)));
  // The shared vocabularies have lines of their own, so a prop taking one is written bare.
  const shared = [canon.TONES, canon.ICONS];

  const used = new Set<string>();
  const noteFor = (key: string): string | undefined => {
    const note = notes.get(key);
    if (note !== undefined) {
      used.add(key);
    }
    return note;
  };

  const lines = new Map<string, string[]>();
  for (const name of names) {
    const props = Object.entries(propsOf(name)).filter(([prop]) => !common.includes(prop));
    const ordered = [...props.filter(([, spec]) => spec.required), ...props.filter(([, spec]) => !spec.required)];
    const segments = ordered.map(([prop, spec]) => {
      const key = `${name}.${prop}`;
      let text = spec.required ? `${prop}*` : prop;
      if (spec.kind === "enum" && spec.enum && !shared.some((list) => sameList(spec.enum, list))) {
        text += ` ${spec.enum.join("|")}`;
      }
      if (spec.kind === "object" && typeof spec.max === "number") {
        text += ` ≤${spec.max}`;
      }
      const record = canon.RECORD_FIELDS[key];
      const note = noteFor(key);
      if (record && note !== undefined) {
        throw new SkillSourceError(
          `${key} has a note, but the canon exports its shape in RECORD_FIELDS; remove the note`,
        );
      }
      const shape = record ? recordShape(record, shared) : note;
      return shape === undefined ? text : `${text} (${shape})`;
    });
    // Components with the same props share a line (Row and Column).
    const body = segments.join(", ");
    lines.set(body, [...(lines.get(body) ?? []), name]);
  }
  const list = [...lines]
    .map(([body, group]) => `- ${group.map((name) => `\`${name}\``).join(" ")}${body ? ` ${body}` : ""}`)
    .join("\n");

  const commonText = listPhrase(
    common.map((prop) => {
      const note = noteFor(`*.${prop}`);
      return note === undefined ? `\`${prop}\`` : `\`${prop}\` (${note})`;
    }),
  );

  for (const key of notes.keys()) {
    if (!used.has(key)) {
      throw new SkillSourceError(
        `the note for ${key} names no prop the canon has (or one every component takes, as *.<prop>)`,
      );
    }
  }
  return { common: commonText, list };
}

function renderLimits(limits: object, phrases: Map<string, string>): string {
  for (const key of phrases.keys()) {
    if (!(key in limits)) {
      throw new SkillSourceError(`the limits phrase for ${key} names no key of LIMITS`);
    }
  }
  return Object.entries(limits)
    .map(([key, value]: [string, unknown]) => {
      if (typeof value !== "number") {
        throw new SkillSourceError(`LIMITS.${key} is not a number`);
      }
      const phrase = phrases.get(key);
      if (phrase === undefined || !phrase.includes("{n}")) {
        throw new SkillSourceError(`LIMITS.${key} has no phrase with {n} in the prose file's "## Limits" list`);
      }
      return phrase.replace("{n}", String(value));
    })
    .join(", ");
}

/** The skill's bytes from its sources. Pure; throws on anything it cannot place exactly. */
export function renderUiCardsSkill(sources: UiCardsSkillSources): string {
  const { canon, tools } = sources;
  const { skeleton, notes } = readUiCardsSkillProse(sources.prose);
  const components = renderComponents(canon, notes.props);
  const bindableEnums = Object.entries(canon.COMPONENTS).flatMap(([name, spec]) =>
    Object.entries(spec.props)
      .filter(([, prop]) => prop.kind === "enum" && prop.bindable)
      .map(([prop]) => `a \`${name}\` ${prop}`),
  );
  if (bindableEnums.length === 0) {
    throw new SkillSourceError("no enum prop takes a binding any more; rewrite the Bindings line in the prose file");
  }

  const slots: Record<string, string> = {
    "a2ui.version": canon.A2UI_VERSION,
    "ui_show.signature": signature(tools.show.name, tools.show.input),
    "ui_update.signature": signature(tools.update.name, tools.update.input),
    "ui_update.patch": patchShape(tools.update.input),
    "ui_update.max_patches": String(tools.maxPatches),
    "ui_invalid.max_errors": String(tools.maxErrors),
    "action.reopen": canon.REOPEN_ACTION,
    "action.dismiss": canon.DISMISS_ACTION,
    "enums.bindable": listPhrase(bindableEnums),
    functions: canon.FUNCTIONS.join(", "),
    "components.common": components.common,
    "components.list": components.list,
    tones: canon.TONES.join(", "),
    icons: canon.ICONS.join(", "),
    "id.max_chars": String(maxChars(canon.ID_PATTERN, "ID_PATTERN")),
    "action_name.max_chars": String(maxChars(canon.ACTION_NAME_PATTERN, "ACTION_NAME_PATTERN")),
    reserved_actions: reservedActions(canon.RESERVED_ACTIONS),
    "reserved_icons.families": listPhrase(iconFamilies(canon.RESERVED_ICONS)),
    "link.protocols": canon.LINK_PROTOCOLS.map((protocol) => `\`${protocol}\``).join(" or "),
    "media.protocols": canon.MEDIA_PROTOCOLS.map((protocol) => `\`${protocol}\``).join(" or "),
    "chart.max_bars": String(canon.CHART_MAX_POINTS.bar),
    "chart.max_points": String(canon.CHART_MAX_POINTS.line),
    "files.max": String(canon.FILE_CHIPS_MAX),
    limits: renderLimits(canon.LIMITS, notes.limits),
  };

  const filled = new Set<string>();
  const out = skeleton.replace(/\{\{([a-z0-9_.]+)\}\}/g, (_, name: string) => {
    const value = slots[name];
    if (value === undefined) {
      throw new SkillSourceError(`the prose file names a slot the generator does not fill: {{${name}}}`);
    }
    filled.add(name);
    return value;
  });
  const unused = Object.keys(slots).filter((name) => !filled.has(name));
  if (unused.length > 0) {
    throw new SkillSourceError(`the prose file never places ${unused.map((name) => `{{${name}}}`).join(", ")}`);
  }
  if (out.includes("{{") || out.includes("\r")) {
    throw new SkillSourceError("the skill would carry an unfilled slot or a carriage return");
  }
  return out;
}

/** Write the skill when it changed, or (`check`) only report whether it would. */
export function writeUiCardsSkill(params?: { runtimeRoot?: string; outputPath?: string; check?: boolean }): {
  changed: boolean;
  wrote: boolean;
  outputPath: string;
} {
  const runtimeRoot = path.resolve(params?.runtimeRoot ?? RUNTIME_ROOT);
  const outputPath = path.resolve(runtimeRoot, params?.outputPath ?? UI_CARDS_SKILL_PATH);
  const next = renderUiCardsSkill(loadUiCardsSkillSources(runtimeRoot));
  let current: string | null = null;
  try {
    current = fs.readFileSync(outputPath, "utf8");
  } catch {
    current = null;
  }
  const changed = current !== next;
  if (params?.check || !changed) {
    return { changed, wrote: false, outputPath };
  }
  fs.writeFileSync(outputPath, next, "utf8");
  return { changed, wrote: true, outputPath };
}

const args = new Set(process.argv.slice(2));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (args.has("--check") === args.has("--write")) {
    console.error("usage: generate-ui-cards-skill.ts --write | --check");
    process.exit(2);
  }
  const result = writeUiCardsSkill({ check: args.has("--check") });
  const where = path.relative(process.cwd(), result.outputPath);
  if (args.has("--check") && result.changed) {
    console.error(`${where} is stale: run pnpm ui-cards:skill:gen in runtime/`);
    process.exit(1);
  }
  console.log(result.wrote ? `wrote ${where}` : `${where} is up to date`);
}
