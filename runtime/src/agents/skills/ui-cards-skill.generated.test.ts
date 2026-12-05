/**
 * The `ui-cards` skill is generated (private-repo/1p/plans/ui-cards/sections/05-teaching-agents.md,
 * section 3): `scripts/generate-ui-cards-skill.ts` writes
 * `assets/skills/ui-cards/SKILL.md` from the canon catalogue, the card
 * tools' schemas and the hand-written
 * `scripts/ui-cards-skill.prose.md.tmpl`.
 *
 * This file pins the committed skill to the generator's output byte for byte,
 * so a change to the canon or a tool schema that nobody
 * regenerated for fails here rather than teaching models a card the renderer
 * no longer draws. The fix is always `pnpm ui-cards:skill:gen` in `runtime/`,
 * never a hand edit of SKILL.md. It also proves the pin can fail: each fact the
 * skill states moves the output when its owner moves, the generator stops on
 * anything it cannot place, and the few shapes written by hand in the prose
 * file are shapes the canon's validator accepts.
 *
 * What the skill SAYS is checked against the canon and the real
 * tools by `ui-cards-skill.parity.test.ts`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadUiCardsSkillSources,
  PROSE_END_MARKER,
  readUiCardsSkillProse,
  renderUiCardsSkill,
  UI_CARDS_SKILL_PATH,
  UI_CARDS_SKILL_PROSE_PATH,
  type UiCardsSkillSources,
  writeUiCardsSkill,
} from "../../../scripts/generate-ui-cards-skill.js";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";

const RUNTIME_ROOT = path.resolve(import.meta.dirname, "../../..");
const REGENERATE = "SKILL.md is generated: run `pnpm ui-cards:skill:gen` in runtime/ and commit the result";

/** The shipped sources, with whatever a case changes. Each call is a fresh, unfrozen copy. */
function sources(change?: (copy: UiCardsSkillSources) => void): UiCardsSkillSources {
  const shipped = loadUiCardsSkillSources();
  const canon = shipped.canon;
  const copy: UiCardsSkillSources = {
    prose: shipped.prose,
    // Field by field: the catalogue module also exports functions, which do not clone.
    canon: {
      A2UI_VERSION: canon.A2UI_VERSION,
      COMPONENTS: structuredClone(canon.COMPONENTS),
      RECORD_FIELDS: structuredClone(canon.RECORD_FIELDS),
      TONES: [...canon.TONES],
      ICONS: [...canon.ICONS],
      RESERVED_ICONS: [...canon.RESERVED_ICONS],
      FUNCTIONS: [...canon.FUNCTIONS],
      LIMITS: { ...canon.LIMITS },
      ID_PATTERN: canon.ID_PATTERN,
      ACTION_NAME_PATTERN: canon.ACTION_NAME_PATTERN,
      DISMISS_ACTION: canon.DISMISS_ACTION,
      REOPEN_ACTION: canon.REOPEN_ACTION,
      RESERVED_ACTIONS: [...canon.RESERVED_ACTIONS],
      LINK_PROTOCOLS: [...canon.LINK_PROTOCOLS],
      MEDIA_PROTOCOLS: [...canon.MEDIA_PROTOCOLS],
      CHART_MAX_POINTS: { ...canon.CHART_MAX_POINTS },
      FILE_CHIPS_MAX: canon.FILE_CHIPS_MAX,
    },
    tools: structuredClone(shipped.tools),
  };
  change?.(copy);
  return copy;
}

/** The canon's component table as a mutable copy. */
type MutableComponents = Record<string, { props: Record<string, Record<string, unknown>> }>;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the generated ui-cards skill", () => {
  it("is committed exactly as the generator writes it", () => {
    const committed = fs.readFileSync(path.join(RUNTIME_ROOT, UI_CARDS_SKILL_PATH), "utf8");
    expect(committed.length).toBeGreaterThan(5000);
    expect(committed, REGENERATE).toBe(renderUiCardsSkill(loadUiCardsSkillSources()));
  });

  it("teaches a display card's page on the Card line and in the links rule (DECISIONS 74)", () => {
    const committed = fs.readFileSync(path.join(RUNTIME_ROOT, UI_CARDS_SKILL_PATH), "utf8");
    expect(committed).toContain(
      "- `Card` child*, href (the page a display card is about, such as a hotel, a product, a place, a fare or an article: the whole card opens it",
    );
    expect(committed).toContain("never on a choice's option or a card with an input)");
    expect(committed).toContain(
      "A display card about one thing with a page also sets that page as its `Card`'s `href`, so the whole card opens it.",
    );
  });

  it("moves with every owner it reads, so the byte pin fails when one moves without a regeneration", () => {
    const shipped = renderUiCardsSkill(sources());
    const components = (copy: UiCardsSkillSources) => copy.canon.COMPONENTS as MutableComponents;
    // Each case adds a marker no real source carries, so none of them depends on today's values.
    const cases: Array<[string, (copy: UiCardsSkillSources) => void, string]> = [
      [
        "a limit",
        (copy) => {
          copy.canon.LIMITS = { ...copy.canon.LIMITS, maxVaultFields: 9001 };
        },
        "9001 vault fields",
      ],
      [
        "an icon",
        (copy) => {
          copy.canon.ICONS = [...copy.canon.ICONS, "zz-icon"];
        },
        ", zz-icon.",
      ],
      [
        "a tone",
        (copy) => {
          copy.canon.TONES = [...copy.canon.TONES, "zz-tone"];
        },
        ", zz-tone.",
      ],
      [
        "a function",
        (copy) => {
          copy.canon.FUNCTIONS = [...copy.canon.FUNCTIONS, "zzFunction"];
        },
        ", zzFunction.",
      ],
      [
        "a reserved action",
        (copy) => {
          copy.canon.RESERVED_ACTIONS = [...copy.canon.RESERVED_ACTIONS, "zz-retract"];
        },
        "`zz-retract`",
      ],
      [
        "a reserved icon family",
        (copy) => {
          copy.canon.RESERVED_ICONS = [...copy.canon.RESERVED_ICONS, "zz-mark"];
        },
        "and zz-mark families",
      ],
      [
        "a link protocol",
        (copy) => {
          copy.canon.LINK_PROTOCOLS = [...copy.canon.LINK_PROTOCOLS, "zz:"];
        },
        "`zz:` href",
      ],
      [
        "a media protocol",
        (copy) => {
          copy.canon.MEDIA_PROTOCOLS = [...copy.canon.MEDIA_PROTOCOLS, "zz:"];
        },
        "`zz:` only, never SVG",
      ],
      [
        "the id cap",
        (copy) => {
          copy.canon.ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,876}$/;
        },
        "at most 877 characters",
      ],
      [
        "a required prop",
        (copy) => {
          components(copy).Divider!.props.zzAxis = { kind: "string", required: true };
        },
        "- `Divider` zzAxis*",
      ],
      [
        "an enum",
        (copy) => {
          components(copy).Image!.props.zzFit = { kind: "enum", enum: ["zz-a", "zz-b"] };
        },
        "zzFit zz-a|zz-b",
      ],
      [
        "a list cap",
        (copy) => {
          components(copy).Tabs!.props.zzPanels = { kind: "object", max: 9001 };
        },
        "zzPanels ≤9001",
      ],
      [
        "a record field",
        (copy) => {
          (copy.canon.RECORD_FIELDS["Stepper.steps"] as Record<string, unknown>).zzField = { kind: "string" };
        },
        "zzField?}]",
      ],
      [
        "a field of a record held in a record",
        (copy) => {
          const tabs = copy.canon.RECORD_FIELDS["Tabs.tabs"] as Record<string, { fields?: Record<string, unknown> }>;
          tabs.badge!.fields!.zzIcon = { kind: "string" };
        },
        "badge {label, tone?, zzIcon?}",
      ],
      [
        "a bindable enum",
        (copy) => {
          components(copy).Text!.props.zzMode = { kind: "enum", enum: ["zz-a", "zz-b"], bindable: true };
        },
        "a `Text` zzMode",
      ],
      [
        "a tool parameter",
        (copy) => {
          copy.tools.show.input = {
            ...copy.tools.show.input,
            properties: { ...copy.tools.show.input.properties, zzTheme: {} },
          };
        },
        "zzTheme? }`",
      ],
      [
        "a chart's caps (DECISIONS 92)",
        (copy) => {
          copy.canon.CHART_MAX_POINTS = { bar: 9001, line: 9002 };
        },
        "at most 9001 bars",
      ],
      [
        "a line's cap",
        (copy) => {
          copy.canon.CHART_MAX_POINTS = { bar: 12, line: 9002 };
        },
        "at most 9002 points",
      ],
      [
        "a list of files' cap",
        (copy) => {
          copy.canon.FILE_CHIPS_MAX = 9001;
        },
        "none to 9001 files",
      ],
      [
        "the patch cap",
        (copy) => {
          copy.tools.maxPatches = 9001;
        },
        "`patches`: up to 9001 ",
      ],
    ];
    for (const [what, change, expected] of cases) {
      const moved = renderUiCardsSkill(sources(change));
      expect(shipped, `${what}: the shipped skill does not already say it`).not.toContain(expected);
      expect(moved, `${what} reaches the skill`).toContain(expected);
    }
  });

  it("stops rather than write a skill with a hole in it", () => {
    const prose = sources().prose;
    const refusals: Array<[string, (copy: UiCardsSkillSources) => void, RegExp]> = [
      [
        "a limit with no phrase",
        (copy) => {
          copy.canon.LIMITS = { ...copy.canon.LIMITS, maxTabs: 8 };
        },
        /LIMITS\.maxTabs has no phrase/,
      ],
      [
        "a phrase for no limit",
        (copy) => {
          copy.prose = prose.replace("- `maxDepth`:", "- `maxDeep`: {n} deep\n- `maxDepth`:");
        },
        /maxDeep names no key/,
      ],
      [
        "a slot nobody fills",
        (copy) => {
          copy.prose = prose.replace("Tones: {{tones}}.", "Tones: {{tone_list}}.");
        },
        /does not fill: \{\{tone_list\}\}/,
      ],
      [
        "a fact the prose never places",
        (copy) => {
          copy.prose = prose.replace("Tones: {{tones}}.", "Tones: as drawn.");
        },
        /never places \{\{tones\}\}/,
      ],
      [
        "a note on no prop",
        (copy) => {
          copy.prose = prose.replace("- `ChoicePicker.value`:", "- `ChoicePicker.values`:");
        },
        /ChoicePicker\.values names no prop/,
      ],
      [
        "a note where the canon exports the shape",
        (copy) => {
          copy.prose = prose.replace(
            "- `ChoicePicker.value`:",
            "- `Tabs.tabs`: [{title, child}]\n- `ChoicePicker.value`:",
          );
        },
        /Tabs\.tabs has a note, but the canon exports its shape/,
      ],
      [
        "no marker line",
        (copy) => {
          copy.prose = prose.replace(PROSE_END_MARKER, "<!-- notes -->");
        },
        /no marker line/,
      ],
    ];
    for (const [what, change, error] of refusals) {
      expect(() => renderUiCardsSkill(sources(change)), what).toThrow(error);
    }
  });

  it("writes only the hand-written shapes the canon's validator accepts", () => {
    const { notes } = readUiCardsSkillProse(sources().prose);
    const sample: Record<string, unknown> = {
      label: "Monthly",
      value: "monthly",
      description: "Billed each month",
      name: "stripe-api-key",
      kind: "api-key",
      title: "Stripe",
      default: true,
      tags: ["billing"],
      aliases: ["stripe"],
      sublabel: "LHR",
      // A question's reveal (DECISIONS 88): the right option's value and a line on why.
      answer: "monthly",
      note: "Billed each month",
      // An org chart node (D-1204): title, optional subtitle/note/badge/tone/children.
      subtitle: "VP Engineering",
      badge: "24",
      tone: "brand",
      children: [{ title: "Platform" }],
    };
    // One card per note that writes a shape, the item placed where the note says.
    const cards: Record<string, (item: Record<string, unknown>) => unknown> = {
      "ChoicePicker.options": (item) => ({
        components: [{ id: "root", component: "ChoicePicker", options: [item], value: [] }],
      }),
      "Segmented.options": (item) => ({
        components: [
          { id: "root", component: "Segmented", options: [item, { ...item, value: "yearly" }], value: "monthly" },
        ],
      }),
      "VaultField.persist": (item) => ({
        components: [
          { id: "root", component: "FormFlow", children: ["key"], action: { event: { name: "save" } } },
          {
            id: "key",
            component: "VaultField",
            label: "API key",
            value: { path: "/__vault/stripe-api-key" },
            persist: item,
          },
        ],
      }),
      "Route.from": (item) => ({
        components: [{ id: "root", component: "Route", from: item, to: "MUC" }],
      }),
      "Route.to": (item) => ({
        components: [{ id: "root", component: "Route", from: "LHR", to: item }],
      }),
      "ChoiceCards.reveal": (item) => ({
        components: [
          {
            id: "root",
            component: "ChoiceCards",
            options: [{ value: "monthly", title: "Monthly" }],
            value: { path: "/pick" },
            action: { event: { name: "answer" } },
            autoSubmit: true,
            columns: 1,
            reveal: item,
          },
        ],
      }),
      "OrgChart.root": (item) => ({
        components: [{ id: "root", component: "OrgChart", root: item }],
      }),
      "*.accessibility": (item) => ({
        components: [{ id: "root", component: "Text", text: "Hello", accessibility: item }],
      }),
    };

    const shapes = [...notes.props].flatMap(([key, note]) => {
      const fields = note.replaceAll("`", "").match(/^\[?\{\s*([^}]*)\}/)?.[1];
      return fields === undefined ? [] : [{ key, fields: fields.split(",").map((field) => field.trim()) }];
    });
    expect(shapes.map((shape) => shape.key).toSorted()).toEqual(Object.keys(cards).toSorted());

    for (const { key, fields } of shapes) {
      const item = Object.fromEntries(
        fields.map((field) => {
          const name = field.replace(/\?$/, "");
          expect(sample, `${key}: a sample value for ${name}`).toHaveProperty(name);
          return [name, sample[name]];
        }),
      );
      const card = cards[key]!;
      expect(validateCardStructure(card(item)), `${key}: every field the note writes is accepted`).toMatchObject({
        ok: true,
      });
      // The control: the same card refuses a field the note does not write, so acceptance is not vacuous.
      expect(validateCardStructure(card({ ...item, colour: "red" })).ok, `${key}: an unknown field is refused`).toBe(
        false,
      );
      for (const field of fields.filter((candidate) => !candidate.endsWith("?"))) {
        const { [field]: _left, ...without } = item;
        expect(validateCardStructure(card(without)).ok, `${key}: ${field} is written as required`).toBe(false);
      }
    }
  });

  it("checks a stale skill without touching it, and a second write changes nothing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-ui-cards-skill-"));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, path.dirname(UI_CARDS_SKILL_PROSE_PATH)), { recursive: true });
    fs.copyFileSync(path.join(RUNTIME_ROOT, UI_CARDS_SKILL_PROSE_PATH), path.join(root, UI_CARDS_SKILL_PROSE_PATH));
    const output = path.join(root, UI_CARDS_SKILL_PATH);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, "stale\n", "utf8");

    expect(writeUiCardsSkill({ runtimeRoot: root, check: true })).toMatchObject({ changed: true, wrote: false });
    expect(fs.readFileSync(output, "utf8")).toBe("stale\n");

    expect(writeUiCardsSkill({ runtimeRoot: root })).toMatchObject({ changed: true, wrote: true });
    expect(fs.readFileSync(output, "utf8")).toBe(renderUiCardsSkill(loadUiCardsSkillSources()));
    expect(writeUiCardsSkill({ runtimeRoot: root })).toMatchObject({ changed: false, wrote: false });
  });
});
