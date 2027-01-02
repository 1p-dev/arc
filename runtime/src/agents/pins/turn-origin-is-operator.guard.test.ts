import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Two answers to "is this turn inside" may exist, and only because they decide different things (Bram's ruling 1 on
 * PR #208): `turnOriginIsOperator` (`agents/pins/turn-origin-is-operator.ts`) reads the origin alone, for what stays in
 * the session (pins, compaction, context notices, the tools offered to an empty decision, and the settings the
 * `inside-turn.ts` refusal guards). Reach (a coding harness, the paired computer, the nodes tool, exec on a node, the
 * paired browser, the delivery door) is the inside rule's alone, `insideTurnDrives` and `turnIsInside`, which also
 * refuse a turn whose origin only its door gave or whose records would not read.
 *
 * So this reads the runtime's source and fails, naming the file, when a module outside these allow-lists imports the
 * settings-only check, its `inside-turn.ts` wrapper, or calls the bare `isInsideOrigin`. A new caller is added here
 * only after deciding it reaches nothing outside its session. Comments are left out.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** May import `pins/turn-origin-is-operator`: what stays in the session. */
const SETTINGS_CHECK_READERS = new Set([
  "agents/context-notices.ts",
  "agents/pi-embedded-runner/run/attempt.ts",
  "agents/tools/inside-turn.ts",
  "agents/tools/pins-tool.ts",
]);

/** May import `tools/inside-turn` (`readInsideTurnRefusal`): settings a session or the operator's layout keeps. */
const INSIDE_TURN_READERS = new Set([
  "agents/subagent-spawn.ts",
  "agents/team-chat/teammate-move.ts",
  "agents/tools/apps-site-wide-card.ts", // Only raises the operator's card; saves on their yes.
  "agents/tools/apps-tool.ts",
  "agents/tools/compaction-settings-param.ts",
  "agents/tools/compaction-tool.ts",
  "agents/tools/panels.ts",
  "agents/tools/pins-tool.ts",
]);

/**
 * May call `isInsideOrigin`: the origin module, the settings check, the plugin narrowing of a stated origin, and how a
 * command's output is shown.
 */
const BARE_ORIGIN_READERS = new Set([
  "agents/pins/turn-origin-is-operator.ts",
  // Only whether a command's output is shown to its reader as written. `resolveExecStartingOrigin` has judged the origin by `turnIsInside`.
  "agents/tool-result-mask/as-written.ts",
  "plugins/runtime/plugin-session-input-origin.ts",
  "sessions/message-origin.ts",
]);

/** Paths that reach outside the session: none of them may read the settings-only answer, whatever the lists say. */
const REACH_PATHS = [
  /^agents\/harness-permissions\//,
  /^agents\/tools\/policy\/operator-devices\.ts$/,
  /^agents\/tools\/nodes-/,
  /^agents\/bash-tools\.exec/,
  /^agents\/tools\/browser-tool/,
  /^agents\/steering\.ts$/,
  /^acp\//,
  /^mcp-server\//,
  /^gateway\/server-methods\/chat-send-harness\.ts$/,
];

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        files.push(...sourceFiles(full));
      }
    } else if (/\.(ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join("/");
const isTest = (file: string) => /\.test\.|test-helpers|test-support|test-fixtures|\/test\//.test(rel(file));

/** Comments out, so only code is read. A `//` inside a string (a URL) follows a non-space and is kept. */
function codeOf(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

const production = sourceFiles(SRC)
  .filter((file) => !isTest(file))
  .map((file) => ({ path: rel(file), code: codeOf(fs.readFileSync(file, "utf8")) }));

function offenders(test: (code: string) => boolean, allowed: ReadonlySet<string>): string[] {
  return production.filter((file) => test(file.code) && !allowed.has(file.path)).map((file) => file.path);
}

describe("the settings-only inside check never decides reach", () => {
  it("only the settings readers import pins/turn-origin-is-operator", () => {
    expect(offenders((code) => /pins\/turn-origin-is-operator(\.js)?["']/.test(code), SETTINGS_CHECK_READERS)).toEqual(
      [],
    );
  });

  it("only the settings readers import tools/inside-turn", () => {
    expect(offenders((code) => /\/inside-turn(\.js)?["']/.test(code), INSIDE_TURN_READERS)).toEqual([]);
  });

  it("only the origin module, the settings check, the plugin narrowing and the output rule call isInsideOrigin", () => {
    expect(offenders((code) => /\bisInsideOrigin\s*\(/.test(code), BARE_ORIGIN_READERS)).toEqual([]);
  });

  it("no harness, nodes, exec, browser, steer or delivery-door path is on any list", () => {
    const listed = [...SETTINGS_CHECK_READERS, ...INSIDE_TURN_READERS, ...BARE_ORIGIN_READERS];
    expect(listed.filter((file) => REACH_PATHS.some((reach) => reach.test(file)))).toEqual([]);
  });

  it("every listed file exists, so the lists cannot go stale", () => {
    const listed = [...SETTINGS_CHECK_READERS, ...INSIDE_TURN_READERS, ...BARE_ORIGIN_READERS];
    expect(listed.filter((file) => !fs.existsSync(path.join(SRC, file)))).toEqual([]);
  });
});
