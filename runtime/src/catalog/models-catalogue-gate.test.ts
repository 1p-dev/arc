import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseJsonc } from "./catalogue-format.js";
import { bundledCatalogueDir } from "./catalogue-holder.js";

// The publish gate runs as the workflow runs it: plain `node` on the .mjs,
// which imports catalogue-format.ts through Node's own type stripping.
const RUNTIME_ROOT = path.resolve(bundledCatalogueDir(), "..", "..", "..");
const CHECK = path.join(RUNTIME_ROOT, "scripts", "models-catalogue", "check.mjs");

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runCheck(...args: string[]): { status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [CHECK, ...args], { encoding: "utf8", stdio: "pipe" });
    return { status: 0, output: stdout };
  } catch (err) {
    const failure = err as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? -1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

/** A writable copy of the catalogue source directory. */
function copySources(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-gate-"));
  temps.push(dir);
  for (const name of fs.readdirSync(bundledCatalogueDir())) {
    fs.copyFileSync(path.join(bundledCatalogueDir(), name), path.join(dir, name));
  }
  return dir;
}

function readJsonc(file: string): Record<string, unknown> {
  return parseJsonc(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** The single-file shape revision 1 was published in, built from a source directory. */
function legacyPublished(dir: string, revision: number): string {
  const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
  const models = Object.fromEntries(
    index.providers.map((provider) => [
      provider,
      (readJsonc(path.join(dir, `${provider}.jsonc`)).models as unknown[]) ?? [],
    ]),
  );
  const file = path.join(dir, "previous.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision, models }));
  return file;
}

describe("the models-publish gate (check.mjs)", () => {
  it("passes the catalogue in the repository", () => {
    const result = runCheck(bundledCatalogueDir());
    expect(result.output).toContain("models (");
    expect(result.status).toBe(0);
  });

  it("refuses a revision that does not go up", () => {
    const dir = copySources();
    const revision = (readJsonc(path.join(dir, "index.jsonc")) as { revision: number }).revision;
    const result = runCheck(dir, legacyPublished(dir, revision));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`must be higher than the published ${revision}`);
  });

  it("refuses a row that leaves without a superseded, removed or disabled entry", () => {
    const dir = copySources();
    const previous = legacyPublished(dir, 0);
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    // Drop the first row that nothing else depends on, as an author deleting a row would.
    for (const provider of index.providers) {
      const file = path.join(dir, `${provider}.jsonc`);
      const doc = readJsonc(file) as {
        models: Array<{ id: string; recommended?: boolean }>;
        superseded: Record<string, string>;
      };
      const successors = new Set(Object.values(doc.superseded));
      const dropped = doc.models.find((row) => row.recommended !== true && !successors.has(row.id));
      if (!dropped) {
        continue;
      }
      fs.writeFileSync(file, JSON.stringify({ ...doc, models: doc.models.filter((row) => row !== dropped) }));
      const result = runCheck(dir, previous);
      expect(result.status).toBe(1);
      expect(result.output).toContain(`${provider}/${dropped.id} left the catalogue without`);

      // Saying where it went is enough.
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...doc,
          models: doc.models.filter((row) => row !== dropped),
          disabled: [...((doc as { disabled?: unknown[] }).disabled ?? []), dropped],
        }),
      );
      expect(runCheck(dir, previous).status).toBe(0);
      return;
    }
    throw new Error("no droppable row");
  });

  it("refuses a file the strict schema refuses", () => {
    const dir = copySources();
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    const provider = index.providers[0]!;
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as { models: Array<Record<string, unknown>> };
    doc.models[0] = { ...doc.models[0], notAField: true };
    fs.writeFileSync(file, JSON.stringify(doc));
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('unknown field "notAField"');
  });
});
