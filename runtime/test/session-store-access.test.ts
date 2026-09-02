import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Session state must be read through the store API, never by parsing
 * sessions.json directly.
 *
 * The store is SQLite-backed and migrates on first touch: it imports the legacy
 * sessions.json and RENAMES it to sessions.json.premigration.bak. A reader that
 * opens the JSON file therefore sees a full store before the migration and
 * nothing at all afterwards, with no error either way -- it simply behaves as
 * though every session is absent.
 *
 * That is not a theoretical failure. The fleet-wide spawn depth limit was
 * silently disabled by exactly this: the depth walk read sessions.json, the
 * migration renamed it mid-request, every key-shape lookup fell back to depth 1,
 * and nothing surfaced. Three more instances turned up in the same sweep.
 *
 * Read through resolveSessionEntryByKey / forEachSessionEntry / the SessionStore
 * facade in src/config/sessions.js instead. Those self-migrate.
 */

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The store implementation owns the file and legitimately reads and renames it. */
const STORE_OWNED_PREFIXES = ["src/config/sessions/"];

/** Raw filesystem reads. `existsSync` is fine: probing for the file is not parsing it. */
const RAW_READ_CALL = /\b(?:fs\.)?(?:promises\.)?readFileSync\s*\(|\b(?:fs\.)?promises\.readFile\s*\(|\bawait\s+(?:fs\.)?readFile\s*\(/;

/** Reviewed exceptions. Empty on purpose: the tree is clean, so it must stay clean. */
const ALLOWED_RAW_SESSION_READERS = new Set<string>();

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      collectSourceFiles(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts")) {
      continue;
    }
    // Test files and their harnesses may seed fixtures on disk.
    if (/\.test\.ts$/.test(entry.name) || /(^|[.-])test-(?:harness|support|helpers|mocks)\./.test(entry.name)) {
      continue;
    }
    if (/\.(?:e2e-harness|test-harness|cases)\.ts$/.test(entry.name)) {
      continue;
    }
    out.push(full);
  }
  return out;
}

function findRawSessionReaders(): string[] {
  const offenders: string[] = [];
  for (const file of collectSourceFiles(path.join(repoRoot, "src"))) {
    const rel = path.relative(repoRoot, file).split(path.sep).join("/");
    if (STORE_OWNED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
      continue;
    }
    const source = fs.readFileSync(file, "utf8");
    if (!source.includes("sessions.json")) {
      continue;
    }
    // Only flag when the file both names the store file and reads a file raw.
    // Constructing the path to hand to SessionStore is the correct pattern and
    // must not trip this.
    const lines = source.split("\n");
    for (const [index, line] of lines.entries()) {
      if (!line.includes("sessions.json")) {
        continue;
      }
      const window = lines.slice(Math.max(0, index - 4), index + 5).join("\n");
      if (RAW_READ_CALL.test(window)) {
        offenders.push(rel);
        break;
      }
    }
  }
  return [...new Set(offenders)].sort();
}

describe("session store access", () => {
  it("never reads sessions.json directly outside the store implementation", () => {
    const offenders = findRawSessionReaders().filter(
      (rel) => !ALLOWED_RAW_SESSION_READERS.has(rel),
    );
    expect(offenders).toEqual([]);
  });

  it("still detects a raw read when one is introduced", () => {
    // Proves the matcher works, so a silent break cannot make this pass
    // vacuously the way the defect itself did.
    const sample = [
      'const storePath = path.join(dir, "sessions.json");',
      "const raw = fs.readFileSync(storePath, \"utf8\");",
      "const store = JSON.parse(raw);",
    ].join("\n");
    const lines = sample.split("\n");
    const hit = lines.some((line, index) => {
      if (!line.includes("sessions.json")) {
        return false;
      }
      const window = lines.slice(Math.max(0, index - 4), index + 5).join("\n");
      return RAW_READ_CALL.test(window);
    });
    expect(hit).toBe(true);
  });
});
