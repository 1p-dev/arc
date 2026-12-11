import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPONENT_NAMES, LIMITS } from "./a2ui-chat-catalogue.mjs";

/**
 * One owner for the chat card catalogue: the limits, the component list, the
 * vault path and the version string live in `a2ui-chat-catalogue.mjs` and
 * nowhere else under `runtime/src` or `ui/src`.
 *
 * The defect this exists to prevent is the one the model fluency study
 * measured: the renderer draws one list, the validator checks another and the
 * skill teaches a third, and a model is refused for a component the renderer
 * would have drawn, or draws one the validator never checked. The UI cannot
 * import the runtime, which is why the module is a zero-import `.mjs` reached
 * through an alias; a copy "for convenience" on either side is exactly the
 * drift the alias exists to prevent.
 *
 * Source-level, like `agent-write-only-workspace-files.one-owner.test.ts` and
 * `managed-skills-dir.one-owner.test.ts`, because "nobody restates this" is
 * not a claim any behavioural test can make.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, "..");
const uiSrc = path.resolve(here, "..", "..", "..", "ui", "src");
const owner = path.join(runtimeSrc, "canon", "a2ui-chat-catalogue.mjs");

// `maxDepth` and `maxComponents` are left out: the names are generic and other
// subsystems have their own (the TUI's chat log keeps `maxComponents = 180`);
// the remaining seven names are this catalogue's alone.
const GENERIC_LIMIT_NAMES = new Set(["maxDepth", "maxComponents"]);
const limitNames = Object.keys(LIMITS)
  .filter((name) => !GENERIC_LIMIT_NAMES.has(name))
  .join("|");
const playerOneOnly = [
  "ChoiceCards",
  "FormFlow",
  "VaultField",
  "FactList",
  "CardStack",
  "SortableList",
  "KeyValueField",
  "ConfirmField",
  "Segmented",
  "Stepper",
  "Disclosure",
  "Route",
  "Rating",
  "Mark",
  "Table",
  "Chart",
  "OrgChart",
  "Flow",
  "Timeline",
  "Meter",
].join("|");
const anyComponent = COMPONENT_NAMES.join("|");

/** The shapes a hand-rolled copy actually takes. */
const FORBIDDEN = [
  {
    name: "a limit restated as a number",
    pattern: new RegExp(`\\b(?:${limitNames})\\s*[:=]\\s*\\d`),
  },
  {
    name: "the component list restated (two catalogue names as adjacent string literals, one of them Player One's own)",
    pattern: new RegExp(`["'\`](?:${playerOneOnly})["'\`]\\s*,\\s*["'\`](?:${anyComponent})["'\`]`),
  },
  {
    name: "the vault path decided by hand",
    pattern: /\.(?:startsWith|includes)\(\s*["'`]\/__vault/,
  },
  {
    name: "the version string written out",
    pattern: /["'`]v0\.9\.1["'`]/,
  },
] as const;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mjs", ".js", ".mts"]);

/**
 * Restatements that exist today in files other lanes own, pinned as
 * divergences the way `config-path.test.ts` pins its known copies. Each entry
 * must still offend for the sweep to pass: the moment the owning lane imports
 * the canon instead, the entry fails and is removed. Nothing is added here
 * without the owning lane named and a reason.
 */
type KnownRestatement = { root: "runtime" | "ui"; file: string; rule: string; owner: string };
const KNOWN_RESTATEMENTS: readonly KnownRestatement[] = [
  {
    root: "ui",
    file: "components/ui-cards/chat/frame.ts",
    rule: "the component list restated (two catalogue names as adjacent string literals, one of them Player One's own)",
    // The frame rule is in the chat page's eager graph, which carries no catalogue (`host/eager-graph.test.ts`);
    // `chat/frame.test.ts` pins its two lists equal to `INPUT_COMPONENT_NAMES` and `COLLECTION_COMPONENT_NAMES`.
    owner: "ui-cards (chat)",
  },
  // `ui/src/components/ui-cards/host/engine.ts` was pinned here for its
  // `A2UI_VERSION` literal and imports the canon now (2026-10-08); so was
  // `runtime/src/ui-cards/validate.ts`, whose ajv envelope read the version
  // from the canon from the doors wiring series on (2026-10-08).
];

function isKnown(root: "runtime" | "ui", offence: string): boolean {
  return KNOWN_RESTATEMENTS.some(
    (known) => known.root === root && offence.startsWith(`${known.file}: ${known.rule} --`),
  );
}

/** Every source file under a root, tests, declarations, vendored JSON and the owner itself aside. */
function collectSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "a2ui") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (
        !SOURCE_EXTENSIONS.has(path.extname(entry.name)) ||
        /\.test\.[cm]?[jt]sx?$/.test(entry.name) ||
        entry.name.endsWith(".d.mts") ||
        entry.name.endsWith(".d.ts")
      ) {
        continue;
      }
      if (full === owner) {
        continue;
      }
      out.push(full);
    }
  };
  walk(root);
  return out;
}

function offencesIn(root: string): string[] {
  const offences: string[] = [];
  for (const file of collectSources(root)) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      const trimmed = line.trim();
      // Comments narrate the facts on purpose; what is banned is DECIDING with them.
      if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
        continue;
      }
      for (const rule of FORBIDDEN) {
        if (rule.pattern.test(line)) {
          offences.push(`${relative}: ${rule.name} -- ${trimmed}`);
        }
      }
    }
  }
  return offences;
}

describe("the chat card catalogue has one owner", () => {
  it("catches each forbidden idiom in a synthetic line", () => {
    // The positive control. Without it a clean sweep below would be equally
    // consistent with four patterns that match nothing at all.
    const decoys = [
      "  const LIMITS = { maxRenderedNodes: 400, maxVaultFields: 4 };",
      '  const COMPONENTS = ["ChoiceCards", "Text", "Button"];',
      '  if (value.path.startsWith("/__vault/")) {',
      '  const record = { version: "v0.9.1", catalogue: "player-one-chat@1" };',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
  });

  it("leaves the shapes that are not this fact alone", () => {
    for (const line of [
      "  if (components.length > LIMITS.maxComponents) {",
      "  const views = { ChoiceCards: ChoiceCardsView, Text: TextView };",
      '  const label = t("vault.badge");',
      "  expect(record.version).toBe(A2UI_VERSION);",
      '  const kind = "Text";',
    ]) {
      for (const rule of FORBIDDEN) {
        expect(rule.pattern.test(line), `${rule.name} matched "${line.trim()}"`).toBe(false);
      }
    }
  });

  it("reads real source trees", () => {
    // A by-path sweep over an empty or moved directory would assert the
    // absence of an idiom from nothing at all.
    expect(collectSources(runtimeSrc).length).toBeGreaterThan(500);
    expect(collectSources(uiSrc).length).toBeGreaterThan(100);
    expect(fs.existsSync(owner)).toBe(true);
  });

  it("finds no module under runtime/src carrying its own copy", () => {
    expect(offencesIn(runtimeSrc).filter((offence) => !isKnown("runtime", offence))).toEqual([]);
  });

  it("finds no module under ui/src carrying its own copy", () => {
    expect(offencesIn(uiSrc).filter((offence) => !isKnown("ui", offence))).toEqual([]);
  });

  it("keeps each pinned restatement only while it still exists", () => {
    // A fixed file must take its entry with it, or the list grows into an
    // allow-list nobody reads.
    const offences = { runtime: offencesIn(runtimeSrc), ui: offencesIn(uiSrc) };
    for (const known of KNOWN_RESTATEMENTS) {
      expect(
        offences[known.root].some((offence) => offence.startsWith(`${known.file}: ${known.rule} --`)),
        `${known.file} no longer restates (${known.owner} imported the canon); remove its entry`,
      ).toBe(true);
    }
  });
});
