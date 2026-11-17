/**
 * ONE READER OF WHO IS ABOVE A SESSION, enforced over the source text
 * (private-repo/1p/plans/arc/sections/02-the-tree.md, "Re-organising").
 *
 * A session's place is `reportsTo`, and a row written before it carries its
 * lead in `spawnedBy` or `parentSessionKey`. `leadKeyOf` in
 * `sessions/session-lineage.ts` is the only module that reads those three as a
 * fallback chain. A second copy of the chain, `entry.spawnedBy || entry.parentSessionKey`,
 * skips `reportsTo`, so a session moved to another manager would still be
 * reached by the old one's stop, halt and halt-lift. The remedy for a failure
 * here is a sentence: call `leadKeyOf`.
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "sessions/session-lineage.ts";
const NOT_SOURCE = /\.test\.ts$|\.test-helpers\.ts$|\.test-support\.ts$|\.d\.ts$/;

/**
 * Reads that join two of the place fields and are not a place read, each with
 * its reason. Keyed by file and the joined expression, whitespace collapsed.
 */
const NOT_A_PLACE_READ = new Map<string, string>([
  [
    "backup/apply-chats.ts .parentSessionKey ?? links.spawnedBy",
    "reads where a version 1 bundle recorded the lead, a format and not a row",
  ],
]);

/** Two different place fields read as properties and joined by a logical or conditional operator. */
const JOINED =
  /\.(reportsTo|spawnedBy|parentSessionKey)\b[^,;{}]*?(?:\|\||\?\?|&&|\?)[^,;{}]*?\.(reportsTo|spawnedBy|parentSessionKey)\b/g;

async function productionFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        found.push(...(await productionFiles(full)));
      }
      continue;
    }
    if (entry.name.endsWith(".ts") && !NOT_SOURCE.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** Every joined read in a source text, as `<file> <expression>`. */
function joinedPlaceReads(file: string, text: string): string[] {
  return [...withoutComments(text).matchAll(JOINED)]
    .filter((match) => match[1] !== match[2])
    .map((match) => `${file} ${match[0].replace(/\s+/g, " ")}`);
}

describe("who is above a session has one reader", () => {
  it("finds the chain it guards against", () => {
    const chains = [
      "const m = entry.spawnedBy?.trim() || entry.parentSessionKey?.trim();",
      "return !row.spawnedBy && !row.parentSessionKey;",
      "const lead = row.reportsTo ?? row.spawnedBy;",
    ];
    for (const chain of chains) {
      expect(joinedPlaceReads("x.ts", chain)).toHaveLength(1);
    }
    // Two fields copied side by side are not a chain.
    const copied = "({ spawnedBy: a.spawnedBy ?? null, parentSessionKey: a.parentSessionKey })";
    expect(joinedPlaceReads("x.ts", copied)).toEqual([]);
  });

  it("only leadKeyOf reads reportsTo, spawnedBy and parentSessionKey as one chain", async () => {
    const files = await productionFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(1000);
    const offenders: string[] = [];
    let ownerReads = 0;
    for (const full of files) {
      const file = path.relative(SRC_ROOT, full).split(path.sep).join("/");
      const reads = joinedPlaceReads(file, await readFile(full, "utf8"));
      if (file === OWNER) {
        ownerReads = reads.length;
        continue;
      }
      offenders.push(...reads.filter((read) => !NOT_A_PLACE_READ.has(read)));
    }
    expect(offenders).toEqual([]);
    expect(ownerReads).toBeGreaterThan(0);
  });

  // The SQL mirror of leadKeyOf is LEAD_SQL in sessions-db.ts: the children
  // queries and the `spawnedBy` filter that tree visibility rides on read it,
  // so a session moved under a manager is that manager's child in SQL too.
  it("no SQL reads spawnedBy or parentSessionKey as a place: only sessions-db.ts names them, inside LEAD_SQL", async () => {
    const OLD_FIELD = /'\$\.(spawnedBy|parentSessionKey)'/;
    const COMPARED = /json_extract\(data_json, '\$\.(?:spawnedBy|parentSessionKey)'\)\)*\s*(?:=|IN\b|LIKE\b)/;
    const CANONICAL_OLD = /lower\(trim\(json_extract\(data_json, '\$\.spawnedBy'\)\)\)/;
    const named: string[] = [];
    for (const full of await productionFiles(SRC_ROOT)) {
      const file = path.relative(SRC_ROOT, full).split(path.sep).join("/");
      const text = withoutComments(await readFile(full, "utf8"));
      if (OLD_FIELD.test(text)) {
        named.push(file);
        expect(COMPARED.test(text), file).toBe(false);
        expect(CANONICAL_OLD.test(text), file).toBe(false);
      }
    }
    expect(named).toEqual(["config/sessions/sessions-db.ts"]);
  });

  it("each read it lets through is still in the source", async () => {
    const all = new Set<string>();
    for (const full of await productionFiles(SRC_ROOT)) {
      const file = path.relative(SRC_ROOT, full).split(path.sep).join("/");
      for (const read of joinedPlaceReads(file, await readFile(full, "utf8"))) {
        all.add(read);
      }
    }
    expect([...NOT_A_PLACE_READ.keys()].filter((read) => !all.has(read))).toEqual([]);
  });
});
