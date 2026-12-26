/**
 * The `ui-cards` skill (`assets/skills/ui-cards/SKILL.md`) against what it
 * teaches.
 *
 * The skill is written by hand until the slice-7 generator writes it from the
 * canon catalogue (private-repo/1p/plans/ui-cards/sections/05-teaching-agents.md, section 3). A hand copy
 * of the canon's facts is exactly what the one-owner rule forbids unless a
 * parity test pins it, so this file is that pin: every component, prop,
 * required mark, enum and list cap the skill lists is the canon's `COMPONENTS`;
 * every limit it states is `LIMITS`; its tones, icons and functions are the
 * canon's lists; it tables no recipe (a recipe is handed out by `ui_show`);
 * the tool signatures are the tools' own schemas; and its two worked examples go
 * through the real `ui_show` tool over the canon's validator and the real
 * store.
 *
 * When this fails, the skill is what is wrong: change the skill to match the
 * canon or the tools, never the other way round.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTION_NAME_PATTERN,
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  COMPONENT_NAMES,
  COMPONENTS,
  FILE_CHIPS_MAX,
  FUNCTIONS,
  ICONS,
  ID_PATTERN,
  LIMITS,
  LINK_PROTOCOLS,
  MEDIA_PROTOCOLS,
  RESERVED_ACTIONS,
  RESERVED_ICONS,
  TONES,
  VAULT_PATH_PATTERN,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { MAX_UI_UPDATE_PATCHES } from "../../ui-cards/build.js";
import { REMOVED_FILES_WORD } from "../../ui-cards/compose.js";
import { listRecipes } from "../../ui-cards/recipes/index.js";
import { collectDeclaredFields } from "../../ui-cards/spec-fields.js";
import { createUiInstancesStore } from "../../ui-cards/store.js";
import { MAX_LOCATED_ERRORS } from "../../ui-cards/validate.js";
import {
  createUiTools,
  UI_INVALID_HINT,
  UI_SHOW_TOOL_NAME,
  UI_SHOW_WAITING_MESSAGE,
  UI_UPDATE_TOOL_NAME,
  UiShowInput,
  type UiTool,
} from "../tools/ui-show.js";
import { UiUpdateInput } from "../tools/ui-update.js";

/**
 * The layout block that opens "Building from components", spelled out: the operator's three paragraphs (2026-10-09).
 * It lives in the skill only from steering round 28 (ruling 82), so it is pinned here, not to the nano.
 */
const SKILL_LAYOUT_BLOCK =
  "Design the card around the decision the person is making. Identify what they need to notice first, what they need to compare, and what action they can take next. Use a presentation familiar to that category, but adapt it to the number of results and the data actually available.\n\nLet the content determine the layout. When appearance or atmosphere affects the choice, give each item a strong, relevant image above its details. When facts matter more, favour a scannable list; past six items, a row each with a medium image. Keep the deciding facts visible and comparable across items; put supporting detail behind a disclosure or in a secondary view rather than cramming everything in.\n\nDesign for the narrow chat pane: readable text, clear hierarchy, no columns of prose inside small cards. Use tabs only when they clarify distinct views, not to hide options people need to compare. Give images useful descriptions, make the next action obvious, and never invent missing facts or use decoration in place of information. A value you do not have is left out, never a placeholder in its slot; say the gap once in the summary.";

const ASSETS = fileURLToPath(new URL("../../../assets/", import.meta.url));
const SKILL_DIR = path.join(ASSETS, "skills", "ui-cards");
const SKILL = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");

/** The body of one `## ` section, up to the next. */
function section(heading: string): string {
  const start = SKILL.indexOf(`\n## ${heading}\n`);
  expect(start, `the skill has a "## ${heading}" section`).toBeGreaterThanOrEqual(0);
  const end = SKILL.indexOf("\n## ", start + 4);
  return SKILL.slice(start, end === -1 ? undefined : end);
}

/** The one line that starts with `prefix`. */
function lineStarting(text: string, prefix: string): string {
  const lines = text.split("\n").filter((line) => line.startsWith(prefix));
  expect(lines, `exactly one line starts with "${prefix}"`).toHaveLength(1);
  return lines[0] ?? "";
}

/** A comma list after a `Label:` up to the full stop, as the vocabulary lines write them. */
function commaList(line: string): string[] {
  return line
    .slice(line.indexOf(":") + 1)
    .replace(/\.\s*$/, "")
    .split(",")
    .map((item) => item.trim());
}

/** Split at commas outside brackets, braces and parentheses. */
function topLevelSegments(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if ("([{".includes(char)) {
      depth += 1;
    }
    if (")]}".includes(char)) {
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      out.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) {
    out.push(current.trim());
  }
  return out;
}

/** `name { a, b?, c }` in backticks, read as the parameter names and which are optional. */
function signature(toolName: string): Map<string, boolean> {
  const match = SKILL.match(new RegExp("`" + toolName + " \\{ ([^}]*) \\}`"));
  expect(match, `the skill writes the ${toolName} signature`).not.toBeNull();
  const params = new Map<string, boolean>();
  for (const raw of match![1].split(",")) {
    const name = raw.trim();
    params.set(name.replace(/\?$/, ""), name.endsWith("?"));
  }
  return params;
}

function schemaSignature(schema: {
  required: readonly string[];
  properties: Record<string, unknown>;
}): Map<string, boolean> {
  return new Map(Object.keys(schema.properties).map((name) => [name, !schema.required.includes(name)]));
}

function jsonBlocks(): Array<Record<string, unknown>> {
  return [...section("Examples").matchAll(/```json\n([\s\S]*?)\n```/g)].map(
    (match) => JSON.parse(match[1]) as Record<string, unknown>,
  );
}

describe("the ui-cards skill", () => {
  it("is the skill the tools point at, written in the house style", () => {
    const name = SKILL.match(/^name: (.+)$/m)?.[1];
    expect(name).toBe("ui-cards");
    expect(path.basename(SKILL_DIR)).toBe(name);
    expect(UI_INVALID_HINT).toContain(`the ${name} skill`);
    expect(SKILL).toMatch(/^tier: deferred$/m);
    expect(SKILL, "no em-dashes").not.toContain("—");
  });

  it("names the tools by their exported names, with the tools' own parameters", () => {
    const store = createUiInstancesStore({ db: new DatabaseSync(":memory:"), now: () => 0 });
    const tools = createUiTools({
      validate: validateCardStructure,
      store,
      now: () => 0,
      limits: LIMITS,
      catalogue: "",
    });
    const show = tools.uiShow({});
    const update = tools.uiUpdate({});
    expect(show.name).toBe(UI_SHOW_TOOL_NAME);
    expect(update.name).toBe(UI_UPDATE_TOOL_NAME);

    expect(signature(show.name)).toEqual(schemaSignature(UiShowInput));
    expect(signature(update.name)).toEqual(schemaSignature(UiUpdateInput));

    const ops = SKILL.match(/op: ("[a-z]+"(?: \| "[a-z]+")*)/)?.[1]
      .split(" | ")
      .map((op) => JSON.parse(op) as string);
    expect(ops).toEqual(UiUpdateInput.properties.patches.items.properties.op.enum);
    expect(Number(SKILL.match(/`patches`: up to (\d+)/)?.[1])).toBe(MAX_UI_UPDATE_PATCHES);
    expect(Number(SKILL.match(/"ui_invalid".*?at most (\d+) errors/)?.[1])).toBe(MAX_LOCATED_ERRORS);
  });

  it("names only catalogue components in backticks", () => {
    const named = new Set([...SKILL.matchAll(/`([A-Z][A-Za-z]*)`/g)].map((match) => match[1]));
    expect(named.size).toBeGreaterThan(0);
    for (const name of named) {
      expect(COMPONENT_NAMES, `\`${name}\` is a catalogue component`).toContain(name);
    }
  });

  it("lists every component with the canon's props, required marks, allowed values and caps", () => {
    const lines = section("Building from components")
      .split("\n")
      .filter((line) => /^- `[A-Z]/.test(line));
    const listed = new Set<string>();
    for (const line of lines) {
      const head = line.match(/^- ((?:`[A-Z][A-Za-z]*` ?)+)/)![1];
      const names = [...head.matchAll(/`([A-Za-z]+)`/g)].map((match) => match[1]);
      const segments = topLevelSegments(line.slice(2 + head.length));
      for (const name of names) {
        const spec = COMPONENTS[name as keyof typeof COMPONENTS];
        expect(spec, `${name} is a catalogue component`).toBeDefined();
        expect(listed.has(name), `${name} is listed once`).toBe(false);
        listed.add(name);
        const props = new Set<string>();
        for (const segment of segments) {
          const [, prop = "", star] = segment.match(/^([A-Za-z]+)(\*)?/) ?? [];
          const propSpec = spec.props[prop];
          expect(propSpec, `${name}.${prop} is a catalogue prop`).toBeDefined();
          props.add(prop);
          expect(Boolean(star), `${name}.${prop} is marked required exactly when the canon requires it`).toBe(
            propSpec.required === true,
          );
          const values = segment.match(/\b([A-Za-z0-9-]+(?:\|[A-Za-z0-9-]+)+)\b/)?.[1];
          if (values) {
            expect(values.split("|"), `${name}.${prop} allows the canon's values`).toEqual(propSpec.enum);
          }
          const cap = segment.match(/≤(\d+)/)?.[1];
          if (cap) {
            expect(Number(cap), `${name}.${prop} holds the canon's number of items`).toBe(propSpec.max);
          }
        }
        for (const [prop, propSpec] of Object.entries(spec.props)) {
          if (propSpec.required) {
            expect(props, `${name}'s line names its required ${prop}`).toContain(prop);
          }
        }
        // The line before the list says every component also takes these two.
        expect(Object.keys(spec.props)).toEqual(expect.arrayContaining(["accessibility", "weight"]));
      }
    }
    expect([...listed].toSorted()).toEqual([...COMPONENT_NAMES].toSorted());
  });

  it("states every limit as the canon's LIMITS, and no other number on that line", () => {
    const line = lineStarting(section("Arc's rules"), "- **Limits**:");
    const phrases: Array<[RegExp, keyof typeof LIMITS]> = [
      [/(\d+) components/, "maxComponents"],
      [/(\d+) levels deep/, "maxDepth"],
      [/(\d+) rendered nodes/, "maxRenderedNodes"],
      [/(\d+) list items/, "maxListItems"],
      [/(\d+) vault fields/, "maxVaultFields"],
      [/(\d+) action names/, "maxActionNames"],
      [/(\d+) bytes of data/, "maxDataBytes"],
      [/(\d+) characters of text/, "maxTextChars"],
      [/(\d+) per label/, "maxLabelChars"],
      [/(\d+) per option value/, "maxOptionValueChars"],
      [/(\d+) per field label/, "maxFieldLabelChars"],
    ];
    const stated = new Map<string, number>();
    let rest = line;
    for (const [pattern, key] of phrases) {
      const match = line.match(pattern);
      expect(match, `the limits line states ${key}`).not.toBeNull();
      stated.set(key, Number(match![1]));
      rest = rest.replace(match![0], "");
    }
    expect(Object.fromEntries(stated)).toEqual({ ...LIMITS });
    expect(rest.match(/\d+/g), "every number on the limits line is one of the canon's").toBeNull();
  });

  it("gives the canon's tones, icons and functions", () => {
    const body = section("Building from components");
    expect(commaList(lineStarting(body, "Tones:"))).toEqual([...TONES]);
    expect(commaList(lineStarting(body, "Icons,"))).toEqual([...ICONS]);
    expect(commaList(body.match(/Functions: ([^\n]*?)\.(?:\n|$)/)![0])).toEqual([...FUNCTIONS]);
  });

  it("states the id, action-name, reserved, link, media and vault rules as the canon has them", () => {
    const rules = section("Arc's rules");

    const idChars = Number(lineStarting(rules, "- **Ids**:").match(/at most (\d+) characters/)![1]);
    expect(ID_PATTERN.test(`a${"b".repeat(idChars - 1)}`)).toBe(true);
    expect(ID_PATTERN.test(`a${"b".repeat(idChars)}`)).toBe(false);

    const actionLine = lineStarting(rules, "- **Action names**:");
    const actionChars = Number(actionLine.match(/at most (\d+) characters/)![1]);
    expect(ACTION_NAME_PATTERN.test(`a${"b".repeat(actionChars - 1)}`)).toBe(true);
    expect(ACTION_NAME_PATTERN.test(`a${"b".repeat(actionChars)}`)).toBe(false);
    expect(RESERVED_ACTIONS).toEqual(["ui_response", "dismiss", "reopen", "__*"]);
    expect(actionLine).toContain("`ui_response`, `dismiss`, `reopen` and names starting `__`");

    const families = lineStarting(rules, "- **Reserved icons**:")
      .match(/the (.+) families/)![1]
      .split(/, | and /);
    for (const icon of RESERVED_ICONS) {
      expect(
        families.some((family) => icon.includes(family)),
        `reserved icon ${icon} is in a family the skill names`,
      ).toBe(true);
    }
    for (const family of families) {
      expect(
        RESERVED_ICONS.some((icon) => icon.includes(family)),
        `${family} names reserved icons`,
      ).toBe(true);
    }

    const linkLine = lineStarting(rules, "- **Links**:");
    expect([...linkLine.matchAll(/`([a-z]+:)`/g)].map((match) => match[1])).toEqual([...LINK_PROTOCOLS]);
    const mediaLine = lineStarting(rules, "- **Pictures and sounds**:");
    expect([...mediaLine.matchAll(/`([a-z]+:)`/g)].map((match) => match[1])).toEqual([...MEDIA_PROTOCOLS]);

    const vaultLine = lineStarting(rules, "- **Secrets**");
    const persistName = vaultLine.match(/"name": "([^"]+)"/)![1];
    expect(VAULT_PATH_PATTERN.test(`/__vault/${persistName}`)).toBe(true);
    expect(vaultLine).toContain("`/__vault/<name>`");
    // The data never seeds __vault: the canon refuses it.
    expect(validateDataModel({ __vault: { [persistName]: "x" } }).ok).toBe(false);
  });

  it("starts from a recipe, composes when none is close, tables no recipe and never says the retired word (DECISIONS 60)", () => {
    expect(SKILL).toContain(
      "Start from an a2ui recipe when one is close: `ui_show` with only `recipe` returns a finished card, and needs no skill; `ui_show` with `recipe` and `data` shaped like its sample shows it as it is. When none is close, compose",
    );
    // Using a recipe as it is comes first (DECISIONS 68): the agent that rewrote the flights recipe lost its layout.
    expect(SKILL).toMatch(
      /\*\*Adapt a recipe, never abandon it\.\*\* First choice: use it as it is, `ui_show` with `recipe` and `data` shaped like its sample/,
    );
    expect(SKILL).not.toMatch(/^## Recipes$/m);
    expect(SKILL).not.toMatch(/template/i);
    for (const recipe of listRecipes()) {
      expect(SKILL, `${recipe.name}'s when line`).not.toContain(recipe.when);
    }
  });

  it("runs its examples through the real ui_show: the choice waits and answers with the paths the skill says, the tiles are shown with their head", async () => {
    const store = createUiInstancesStore({ db: new DatabaseSync(":memory:"), now: () => 0 });
    let ids = 0;
    const tools = createUiTools({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      store,
      now: () => 0,
      newId: () => `ui_${String(ids++).padStart(20, "a")}`,
    });
    const run = async (tool: UiTool, args: Record<string, unknown>) =>
      JSON.parse((await tool.execute("call", args)).content[0]?.text ?? "{}") as Record<string, unknown>;

    const blocks = jsonBlocks();
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      // The Head line says every card has one: the examples carry it too.
      expect(block.title, "an example's title").toEqual(expect.stringMatching(/\S/));
      expect(block.summary, `${String(block.title)}'s summary`).toEqual(expect.stringMatching(/\S/));
    }
    const shownChoice = await run(tools.uiShow({ sessionKey: "agent:main:main" }), blocks[0]);
    expect(shownChoice).toMatchObject({ status: "waiting", final: ["choose"], message: UI_SHOW_WAITING_MESSAGE });
    const choiceCard = store.get(shownChoice.uiId as string)!;
    const fields = [...collectDeclaredFields(choiceCard.spec, choiceCard.data).keys()].toSorted();
    expect(fields).toEqual(["billing", "plan"]);
    for (const field of fields) {
      expect(section("Examples")).toContain(`\`${field}: `);
    }

    const tiles = blocks[1];
    const shownTiles = await run(tools.uiShow({ sessionKey: "agent:main:main" }), tiles);
    expect(shownTiles).toMatchObject({ status: "shown", final: [] });
    const tilesCard = store.get(shownTiles.uiId as string)!;
    // The head is the tool's own title and summary, which the chat and the channels draw.
    expect(tilesCard.title).toBe(tiles.title);
    expect(tilesCard.summary).toBe(tiles.summary);
  });

  it("teaches multi-series lines, grouped and stacked bars, and sparklines as the canon and ui_show take them (D-1204)", async () => {
    const charts = lineStarting(section("Building from components"), "- **Charts**:");
    const multi = charts.slice(charts.indexOf("Two series"), charts.indexOf("When the exact figures"));
    expect(multi).toBe(
      'Two series to compare over the same points (this year against last, two people\'s scores) are one line chart: the first in `points`, the second in `compare` under the same labels in the same order (leave out a label it has no value for), and `series` names the two for the legend, the first\'s name first, a word or two each. Compare 2 to 4 series by category with `kind: "groupedBar"` (up to 8 categories, `{ label, values }`, `null` for gaps) or 100% shares across 2 to 5 non-negative series with `kind: "stackedBar"` (up to 12 categories), naming `series` in order. A mini trend inside a metric tile is `kind: "sparkline"` (up to 30 points, numbers or `{ label, value }`, tinted via `tone`). ',
    );
    expect(COMPONENTS.Chart.props.compare).toMatchObject({
      kind: "object",
      bindable: true,
      max: COMPONENTS.Chart.props.points.max,
    });
    expect(COMPONENTS.Chart.props.series).toMatchObject({ kind: "object", bindable: true, max: 5 });

    // Cards written as the line says, through the real ui_show: two-line compare, groupedBar, stackedBar, sparkline,
    // and compare refused on a single-series bar.
    const store = createUiInstancesStore({ db: new DatabaseSync(":memory:"), now: () => 0 });
    let id = 0;
    const tools = createUiTools({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      store,
      now: () => 0,
      newId: () => `ui_${String(id++).padStart(20, "c")}`,
    });
    const run = async (args: Record<string, unknown>) =>
      JSON.parse(
        (await tools.uiShow({ sessionKey: "agent:main:main" }).execute("call", args)).content[0]?.text ?? "{}",
      ) as Record<string, unknown>;
    const months = ["Jan", "Feb", "Mar"].map((label, i) => ({ label, value: 1000 + i * 50 }));
    const chart = (kind: string) => ({
      title: "Spending, this year and last",
      summary: "By month",
      components: [
        {
          id: "root",
          component: "Chart",
          kind,
          unit: "£",
          points: { path: "/thisYear" },
          compare: { path: "/lastYear" },
          series: ["This year", "Last year"],
        },
      ],
      data: { thisYear: months, lastYear: [months[0], months[2]] },
    });
    expect(await run(chart("line"))).toMatchObject({ status: "shown" });
    expect(await run(chart("bar"))).toMatchObject({ error: "ui_invalid", errors: [{ path: "/components/0/compare" }] });
    expect(
      await run({
        title: "Revenue by channel",
        summary: "Q1 to Q2",
        components: [
          {
            id: "root",
            component: "Chart",
            kind: "groupedBar",
            series: { path: "/series" },
            points: { path: "/points" },
          },
        ],
        data: {
          series: ["Direct", "Partner"],
          points: [
            { label: "Q1", values: [42, 28] },
            { label: "Q2", values: [48, null] },
          ],
        },
      }),
    ).toMatchObject({ status: "shown" });
    expect(
      await run({
        title: "Ticket share",
        summary: "Q1 to Q2",
        components: [
          {
            id: "root",
            component: "Chart",
            kind: "stackedBar",
            series: { path: "/series" },
            points: { path: "/points" },
          },
        ],
        data: {
          series: ["Web", "Email"],
          points: [
            { label: "Q1", values: [70, 30] },
            { label: "Q2", values: [60, 40] },
          ],
        },
      }),
    ).toMatchObject({ status: "shown" });
    expect(
      await run({
        title: "Weekly revenue",
        summary: "Last 4 weeks",
        components: [{ id: "root", component: "Chart", kind: "sparkline", points: { path: "/pts" }, tone: "success" }],
        data: { pts: [98, 104, 112, 125] },
      }),
    ).toMatchObject({ status: "shown" });
  });

  it("teaches Meter, OrgChart, Flow and Timeline as the canon and ui_show take them (D-1204)", async () => {
    const building = section("Building from components");
    for (const lead of ["- **Meters**:", "- **Org charts**:", "- **Flows**:", "- **Timelines**:"]) {
      lineStarting(building, lead);
    }
    const store = createUiInstancesStore({ db: new DatabaseSync(":memory:"), now: () => 0 });
    let id = 0;
    const tools = createUiTools({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      store,
      now: () => 0,
      newId: () => `ui_${String(id++).padStart(20, "e")}`,
    });
    const run = async (args: Record<string, unknown>) =>
      JSON.parse(
        (await tools.uiShow({ sessionKey: "agent:main:main" }).execute("call", args)).content[0]?.text ?? "{}",
      ) as Record<string, unknown>;
    expect(
      await run({
        title: "Storage quota",
        summary: "11.8 of 10 GB",
        components: [{ id: "root", component: "Meter", value: 11.8, max: 10, target: 8, tone: "danger" }],
      }),
    ).toMatchObject({ status: "shown" });
    expect(
      await run({
        title: "Team structure",
        summary: "2 levels",
        components: [
          {
            id: "root",
            component: "OrgChart",
            root: { title: "VP Engineering", children: [{ title: "Platform" }, { title: "Product UI" }] },
          },
        ],
      }),
    ).toMatchObject({ status: "shown" });
    expect(
      await run({
        title: "Deploy pipeline",
        summary: "2 stages",
        components: [
          {
            id: "root",
            component: "Flow",
            nodes: [
              { id: "build", label: "Build", status: "done" },
              { id: "ship", label: "Ship", status: "active" },
            ],
            edges: [{ from: "build", to: "ship", label: "Pass" }],
          },
        ],
      }),
    ).toMatchObject({ status: "shown" });
    expect(
      await run({
        title: "Release schedule",
        summary: "December",
        components: [
          {
            id: "root",
            component: "Timeline",
            rows: [{ label: "Build", start: "2026-12-04", end: "2026-12-08", progress: 0.5 }],
            milestones: [{ label: "Launch", at: "2026-12-09" }],
            today: "2026-12-06",
          },
        ],
      }),
    ).toMatchObject({ status: "shown" });
  });

  it("teaches a list of files as the canon, ui_show and the answer take it", async () => {
    const files = lineStarting(section("Building from components"), "- **Files**:");
    expect(files).toContain('`displayStyle: "files"` and `variant: "multipleSelection"`');
    expect(files).toContain(`none to ${FILE_CHIPS_MAX} files`);
    expect(files).toContain(`\`<key> ${REMOVED_FILES_WORD}: [<paths>]\``);
    expect(COMPONENTS.ChoicePicker.props.displayStyle?.enum).toContain("files");

    // A card written as the line says, through the real ui_show: the path, its last part as the label, the size, the
    // options bound and the kept list seeded with every path.
    const store = createUiInstancesStore({ db: new DatabaseSync(":memory:"), now: () => 0 });
    const tools = createUiTools({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      store,
      now: () => 0,
      newId: () => "ui_dddddddddddddddddddd",
    });
    const result = JSON.parse(
      (
        await tools.uiShow({ sessionKey: "agent:main:main" }).execute("call", {
          title: "Email to Sam",
          finalActions: ["send"],
          components: [
            { id: "root", component: "Column", children: ["files", "send"] },
            {
              id: "files",
              component: "ChoicePicker",
              label: "Attachments",
              displayStyle: "files",
              variant: "multipleSelection",
              options: { path: "/files" },
              value: { path: "/kept" },
            },
            { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
          ],
          data: {
            files: [{ value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" }],
            kept: ["outbox/q3.pdf"],
          },
        })
      ).content[0]?.text ?? "{}",
    ) as Record<string, unknown>;
    expect(result).toMatchObject({ uiId: "ui_dddddddddddddddddddd", status: "waiting" });
  });

  it("opens building from components with the operator's layout block, once, and names no tiles rule (DECISIONS 57)", () => {
    const building = section("Building from components");
    const paragraphs = building.split("\n\n").map((paragraph) => paragraph.trim());
    expect(paragraphs[0]).toBe("## Building from components");
    // The operator's layout block is three paragraphs (2026-10-09); they open the section as one block.
    expect(paragraphs.slice(1, 4).join("\n\n"), "the layout block comes before any component is named").toBe(
      SKILL_LAYOUT_BLOCK,
    );
    expect(SKILL.split(SKILL_LAYOUT_BLOCK)).toHaveLength(2);
    // The rule that put several things two-up pushed ten Gozo hotels into small tiles; the model knows how sites show them.
    expect(building).not.toMatch(/^- \*\*Tiles\*\*/m);
  });

  it("teaches a head and a strip, and leaves an unknown value off the card", () => {
    const building = section("Building from components");
    for (const lead of ["- **Head**:", "- **Strip**:", "- **One thing**"]) {
      lineStarting(building, lead);
    }
    lineStarting(section("Arc's rules"), "- **Unknown values**");

    // The second example is the shape the Strip line names, so the words and the card cannot part.
    type Component = Record<string, unknown> & { id: string; component: string };
    const tiles = jsonBlocks()[1] as { components: Component[]; data: { stays: Array<Record<string, unknown>> } };
    const byId = new Map(tiles.components.map((component) => [component.id, component]));
    const repeated = (component: Component | undefined) => {
      const childId = (component?.children as { componentId?: string } | undefined)?.componentId;
      return childId ? byId.get(childId) : undefined;
    };
    const grid = byId.get("root")!;
    expect(grid).toMatchObject({ component: "Grid", columns: 2 });
    const tile = repeated(grid)!;
    expect(tile.component).toBe("Card");
    const body = byId.get(tile.child as string)!;
    expect(body.component).toBe("Column");
    expect(byId.get((body.children as string[])[0])?.component, "the picture comes first").toBe("Image");
    const strip = tiles.components.find((component) => component.component === "List")!;
    expect(strip).toMatchObject({ direction: "horizontal" });
    expect(repeated(strip)).toMatchObject({ component: "Image", variant: "smallFeature" });
    expect(
      (body.children as string[]).filter((id) => byId.get(id)?.component === "Image"),
      "one large picture per tile",
    ).toHaveLength(1);

    // A strip holds three to six pictures; a value nobody checked is absent, never a word in its place.
    for (const stay of tiles.data.stays) {
      const images = (stay.images as unknown[] | undefined) ?? [];
      expect(images.length === 0 || (images.length >= 3 && images.length <= 6), `${String(stay.name)}'s strip`).toBe(
        true,
      );
      for (const fact of stay.facts as Array<{ value: string }>) {
        expect(fact.value, `${String(stay.name)}'s facts are values`).toMatch(/\d/);
      }
    }
    expect(
      tiles.data.stays.some((stay) => (stay.facts as Array<{ label: string }>).every((fact) => fact.label !== "Total")),
    ).toBe(true);
  });

  it("keeps the deck for picture-led things browsed one at a time and never for comparing (DECISIONS 81, 84)", () => {
    // The fanned-cards recipe is retired (DECISIONS 84) and ui_show sends an agent that asks for it here for a composed
    // deck, so this line is the one place that says when a deck fits: ruling 81's sets where the picture is the content
    // and the facts a caption, browsed one at a time, never things to compare, since the fan hides the others.
    const deck = lineStarting(section("The tools"), "Use a deck (`CardStack`)");
    expect(deck).toBe(
      "Use a deck (`CardStack`) for picture-led things browsed one at a time, where the picture is the content and the facts its caption: photos, artwork, profiles, cards. Never use it for things to compare, since it hides the others; otherwise a list is the default.",
    );
    // The count it used to give (eight to twenty) invited it for any long set with pictures; linked-rows serves that.
    expect(SKILL).not.toMatch(/eight to twenty/);
    expect(SKILL.match(/CardStack/g)?.length, "the deck line and the component list").toBe(2);
  });
});
