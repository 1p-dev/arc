import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_HARNESS_TABLE } from "./store.js";

/**
 * One owner for the `agent_harness` table of 1p.db: `store.ts` makes every
 * read and write of it.
 *
 * What a reader may do with a row depends on rules the store holds: a harness,
 * account or reach this image does not know reads as no row, and a row is keyed
 * as a turn spells the agent's id. A second module with SQL of its own gets
 * the rows without them, and could treat a row a later image wrote as a
 * harness agent it cannot run. A source check, because a behavior test covers
 * only the readers somebody wrote a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..", "..", "..");

/** The files that may spell the table's name in code, and why. */
const MAY_NAME_THE_TABLE = new Set([
  // Every read and write.
  "src/agents/agent-harness/store.ts",
  // The table, called from the 1p.db migration.
  "src/player-one-db/agent-harness-schema.ts",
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

/** Whether a file names the table, or the store's constant for it, in code; comment lines are skipped. */
function namesTheTableInCode(source: string): boolean {
  const name = /\bagent_harness\b|AGENT_HARNESS_TABLE/;
  return source.split("\n").some((line) => {
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) {
      return false;
    }
    return name.test(code.replace(/\s\/\/.*$/, ""));
  });
}

describe("the agent_harness table has one owner", () => {
  it("is named in code by the store, its schema and the backup census, and nowhere else", () => {
    const files = [path.join(runtimeRoot, "src"), path.join(runtimeRoot, "extensions")].flatMap((dir) =>
      sourceFiles(dir),
    );
    expect(files.length).toBeGreaterThan(1000);
    const naming = files
      .filter((file) => namesTheTableInCode(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(naming).toEqual([...MAY_NAME_THE_TABLE].toSorted());
  });

  it("spells the name the schema creates", () => {
    const schema = fs.readFileSync(path.join(runtimeRoot, "src/player-one-db/agent-harness-schema.ts"), "utf8");
    expect(schema).toContain(`CREATE TABLE IF NOT EXISTS ${AGENT_HARNESS_TABLE} (`);
  });

  it("is written from no other place: the settling, the seeding, the one change of settings, the registry's selection of servers and the removed-account clean-up", () => {
    const naming = (source: string) =>
      source.split("\n").some((line) => !line.trimStart().startsWith("import") && /\bsetAgentHarness\b/.test(line));
    const writing = sourceFiles(path.join(runtimeRoot, "src"))
      .filter((file) => naming(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(runtimeRoot, file).split(path.sep).join("/"))
      .toSorted();
    expect(writing).toEqual([
      "src/agents/agent-harness/seed.ts",
      "src/agents/agent-harness/store.ts",
      "src/agents/agent-harness/update-deps.ts",
      "src/agents/agent-record/settle.ts",
      // Lane D's choice of a harness agent's MCP servers, which the change of settings goes through.
      "src/agents/harness-mcp-selection.ts",
      // Removed accounts cleaned out of harness agents' models, written through setAgentHarness, with no SQL of its own.
      "src/agents/routing/removed-account-harness-models.ts",
    ]);
  });
});
