import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyCatalogueSources } from "../../test/helpers/catalogue-source.js";
import {
  bundledCatalogueModulePath,
  catalogueContentSha256,
  checkBundledCatalogueModule,
  checkRevisionLock,
  parseJsonc,
  readRevisionLock,
  REVISION_LOCK_FILE,
  type RevisionLock,
} from "./catalogue-format.js";
import { catalogueSourceDir, readCatalogueSources } from "./catalogue-holder.js";

const LOCK_SCRIPT = path.resolve(catalogueSourceDir(), "..", "..", "..", "scripts", "models-catalogue", "lock.mjs");

function repositoryLock(): RevisionLock {
  const lock = readRevisionLock(
    parseJsonc(fs.readFileSync(path.join(catalogueSourceDir(), REVISION_LOCK_FILE), "utf8")),
  );
  if (!lock.ok) {
    throw new Error(lock.errors.join("\n"));
  }
  return lock.value;
}

describe("the catalogue's revision lock", () => {
  // THE check: it fails when a catalogue file's content changes and its
  // revision does not. The fix is the recipe in the message and the runbook:
  // raise the revision, then `node scripts/models-catalogue/lock.mjs src/catalog/models --write`.
  it("matches the catalogue in the repository", () => {
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    expect(checkRevisionLock(repositoryLock(), index.revision, catalogueContentSha256(index, files))).toEqual([]);
  });

  it("never records a revision below the baseline of 100", () => {
    // Operator, 2026-09-24: "bump the model revision to 100, which is closer to
    // our truth, continue from there incrementing as normal".
    expect(repositoryLock().revision).toBeGreaterThanOrEqual(100);
  });
});

describe("the content hash", () => {
  const { index, files } = readCatalogueSources(catalogueSourceDir());
  const baseline = catalogueContentSha256(index, files);
  const provider = index.providers[0];
  const file = files.get(provider) as { models: Array<Record<string, unknown>> };

  it("ignores the revision itself", () => {
    expect(catalogueContentSha256({ ...index, revision: index.revision + 7 }, files)).toBe(baseline);
  });

  it("changes with any row, the news and the provider order", () => {
    const edited = new Map(files);
    edited.set(provider, { ...file, models: [{ ...file.models[0], tagline: "different" }, ...file.models.slice(1)] });
    expect(catalogueContentSha256(index, edited)).not.toBe(baseline);
    expect(catalogueContentSha256({ ...index, news: "Something new" }, files)).not.toBe(baseline);
    expect(catalogueContentSha256({ ...index, providers: index.providers.toReversed() }, files)).not.toBe(baseline);
  });

  it("does not change with a comment, because comments are not published", () => {
    const text = fs.readFileSync(path.join(catalogueSourceDir(), `${provider}.jsonc`), "utf8");
    const commented = new Map(files);
    commented.set(provider, parseJsonc(`// an extra comment\n${text.replace("{", "{\n  // and another\n")}`));
    expect(catalogueContentSha256(index, commented)).toBe(baseline);
  });
});

describe("checkRevisionLock", () => {
  const lock = { revision: 100, contentSha256: "a".repeat(64) };

  it("agrees when both the revision and the content are the recorded ones", () => {
    expect(checkRevisionLock(lock, 100, "a".repeat(64))).toEqual([]);
  });

  it("refuses changed content under the same revision, naming the recipe", () => {
    const [problem] = checkRevisionLock(lock, 100, "b".repeat(64));
    expect(problem).toContain("the catalogue changed but its revision is still 100");
    expect(problem).toContain("lock.mjs src/catalog/models --write");
  });

  it("asks for the lock to be rewritten when the revision moved, and refuses a revision that went down", () => {
    expect(checkRevisionLock(lock, 101, "b".repeat(64))[0]).toContain("still records 100");
    expect(checkRevisionLock(lock, 99, "a".repeat(64))[0]).toContain("went down, from 100 to 99");
  });
});

describe("lock.mjs", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function run(...args: string[]): { status: number; output: string } {
    try {
      return {
        status: 0,
        output: execFileSync(process.execPath, [LOCK_SCRIPT, ...args], { encoding: "utf8", stdio: "pipe" }),
      };
    } catch (err) {
      const failure = err as { status?: number; stdout?: string; stderr?: string };
      return { status: failure.status ?? -1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
  }

  it("refuses to record an edit under the old revision, and records it once the revision is raised", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-lock-"));
    temps.push(root);
    const dir = copyCatalogueSources(root);
    expect(run(dir).status).toBe(0);

    const { index, files } = readCatalogueSources(dir);
    const provider = index.providers[0];
    const file = files.get(provider) as { models: Array<Record<string, unknown>> };
    fs.writeFileSync(
      path.join(dir, `${provider}.jsonc`),
      JSON.stringify({ ...file, models: [{ ...file.models[0], tagline: "different" }, ...file.models.slice(1)] }),
    );
    expect(run(dir)).toMatchObject({ status: 1 });
    const refused = run(dir, "--write");
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("its revision is still");

    fs.writeFileSync(path.join(dir, "index.jsonc"), JSON.stringify({ ...index, revision: index.revision + 1 }));
    expect(run(dir, "--write").status).toBe(0);
    expect(run(dir).status).toBe(0);
    // --write regenerated the bundled module with the lock, so the check passes it too.
    expect(checkBundledCatalogueModule(dir)).toEqual([]);
    expect(fs.readFileSync(bundledCatalogueModulePath(dir), "utf8")).toContain(`"revision": ${index.revision + 1},`);
    expect(readRevisionLock(parseJsonc(fs.readFileSync(path.join(dir, REVISION_LOCK_FILE), "utf8")))).toMatchObject({
      ok: true,
      value: { revision: index.revision + 1 },
    });
  });
});
