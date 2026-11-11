import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_PROFILES_TABLE } from "./store.js";

/**
 * One owner for the `agent_profiles` table of 1p.db: `store.ts` makes every
 * read and write of it.
 *
 * What a reader may do with a row depends on where it came from: a chosen row
 * decides, a guessed one is a record, and a profile a later image wrote reads
 * as no row. Those rules are in the store's functions and nowhere in the
 * table, so a second module with SQL of its own gets the rows without them: a
 * guess taken for a choice, or a later image's value written over. A source
 * check, because a behaviour test covers only the readers somebody wrote a
 * case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..", "..");

/** The files that may spell the table's name in code, and why. */
const MAY_NAME_THE_TABLE = new Set([
  // Every read and write.
  "src/agents/agent-profiles/store.ts",
  // The table and its index, called from the 1p.db migration.
  "src/player-one-db/agent-profiles-schema.ts",
  // Which backup scope each table of 1p.db belongs to; it reads no row.
  "src/backup/census.ts",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) && !/\.(?:test|e2e)\.|\.test-/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Whether a file names the table, or the store's constant for it, in code.
 * Read a line at a time: a comment line is skipped and a trailing comment cut.
 * Stripping block comments from the whole file loses code instead, since a
 * glob in a string (`agents/*`) opens one that the next real comment closes.
 */
function namesTheTableInCode(source: string): boolean {
  const name = /agent_profiles|AGENT_PROFILES_TABLE/;
  return source.split("\n").some((line) => {
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) {
      return false;
    }
    return name.test(code.replace(/\s\/\/.*$/, ""));
  });
}

describe("the agent_profiles table has one owner", () => {
  it("is named in code by the store, its schema and the backup census, and nowhere else", () => {
    const files = [path.join(runtimeRoot, "src"), path.join(runtimeRoot, "extensions")].flatMap((dir) =>
      sourceFiles(dir),
    );
    // The walk found the tree, and the owner is in it.
    expect(files.length).toBeGreaterThan(1000);
    const naming = files
      .filter((file) => namesTheTableInCode(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(naming).toEqual([...MAY_NAME_THE_TABLE].toSorted());
  });

  it("spells the name the schema creates", () => {
    const schema = fs.readFileSync(path.join(runtimeRoot, "src/player-one-db/agent-profiles-schema.ts"), "utf8");
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${AGENT_PROFILES_TABLE} (`);
  });
});

/**
 * Every path that registers an agent settles its profile row. A write that
 * registers an agent passes `agentFileReviveIds`, which lifts the id's
 * deletion tombstone, so the files passing it are the registration paths. Each
 * must give the new agent its chosen row or clear the one an earlier agent of
 * the id left (`forgetAgentProfileRowOfNewAgent`): an older image's delete
 * leaves a chosen row behind, and a path that skipped this would hand the next
 * agent of that id a profile chosen for another.
 */
describe("every path that registers an agent settles its profile row", () => {
  /** The config writer itself, which carries the option and registers nothing. */
  const PLUMBING = new Set(["src/config/io.ts", "src/config/mutate.ts"]);

  it("clears or records the row wherever a registration is written", () => {
    const registering = sourceFiles(path.join(runtimeRoot, "src"))
      .map((file) => ({
        name: path.relative(runtimeRoot, file).split(path.sep).join("/"),
        source: fs.readFileSync(file, "utf8"),
      }))
      .filter(({ name, source }) => !PLUMBING.has(name) && source.includes("agentFileReviveIds"));
    // agent_create, the agents.create RPC, the CLI's add, imports, the backup
    // applier, core provisioning and the dev-fake agents.
    expect(registering.length).toBeGreaterThanOrEqual(7);
    const unsettled = registering
      .filter(({ source }) => !/forgetAgentProfileRowOfNewAgent|settleProfiledCreation/.test(source))
      .map(({ name }) => name);
    expect(unsettled).toEqual([]);
  });
});
