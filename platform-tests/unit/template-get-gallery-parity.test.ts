import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_HOME_ENV } from "../../runtime/src/canon/env-names.js";

import {
  getTemplate,
  listSummaries,
  resetTemplateRegistryCacheForTests,
} from "../../runtime/src/agents/template-registry.js";

/**
 * `agent.templates.get` must never answer what `agent.templates.list` does not.
 *
 * The gallery is index-driven for bundled templates: `listSummaries()` reads the
 * pre-built `_gallery-index.json`. `getTemplate()` resolved straight off disk,
 * and a deploy copies `templates/` WITHOUT pruning, so nine packs culled from
 * the index in 2d21a3983 were still on tenant disks. The gallery showed 77 and
 * `agent.templates.get("ecommerce-operator")` still answered -- as did
 * `agent.createFromTemplate`, which is the half that matters: an operator could
 * create an agent from a template the platform had withdrawn. Found live by
 * verify-27.
 *
 * The parity has to hold in BOTH directions, which is why the last two cases
 * are here: a user template is not in the index and must still be gettable
 * (the gallery scans user templates live), and with no index at all the gallery
 * falls back to a full scan, so `get` must fall back with it rather than
 * refusing everything.
 */

let bundled: string;
let home: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["AGENCY_BUNDLED_TEMPLATES_DIR", PLAYER_ONE_HOME_ENV.easy, PLAYER_ONE_HOME_ENV.legacy] as const;

function writeTemplate(dir: string, id: string, title: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${id}.md`),
    `---\ntitle: ${title}\ndomain: general\ndescription: ${title}\n---\n\n# ${title}\n`,
    "utf8",
  );
}

function writeIndex(ids: string[]): void {
  mkdirSync(path.join(bundled, "packs"), { recursive: true });
  writeFileSync(
    path.join(bundled, "packs", "_gallery-index.json"),
    JSON.stringify(
      ids.map((id) => ({
        id,
        name: id,
        title: id,
        domain: "general",
        category: "General",
        description: id,
        source: "bundled",
      })),
    ),
    "utf8",
  );
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "template-get-parity-"));
  bundled = path.join(root, "bundled");
  home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  for (const key of ENV) saved[key] = process.env[key];
  process.env.AGENCY_BUNDLED_TEMPLATES_DIR = bundled;
  process.env.PLAYER_ONE_HOME = home;
  process.env[PLAYER_ONE_HOME_ENV.legacy] = home;

  // Two packs on disk; the gallery index admits only one. This is the shape a
  // tenant is in after a deploy that culled a pack: the directory survives.
  writeTemplate(bundled, "indexed-pack", "Indexed Pack");
  writeTemplate(bundled, "culled-pack", "Culled Pack");
  resetTemplateRegistryCacheForTests();
});

afterEach(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetTemplateRegistryCacheForTests();
  rmSync(path.dirname(bundled), { recursive: true, force: true });
});

describe("get answers exactly what list offers", () => {
  it("refuses a pack directory the gallery index culled", async () => {
    writeIndex(["indexed-pack"]);

    // The gallery is the contract, and it offers one.
    expect((await listSummaries()).map((s) => s.id)).toEqual(["indexed-pack"]);

    // The control: the indexed one IS gettable, so the refusal below is the
    // gate and not a broken loader.
    await expect(getTemplate("indexed-pack")).resolves.toMatchObject({
      id: "indexed-pack",
      source: "bundled",
    });

    // The defect: this directory is on disk and readable, and the gallery does
    // not offer it.
    await expect(getTemplate("culled-pack")).resolves.toBeNull();
  });

  it("refuses every id the gallery does not carry, however the id is spelled", async () => {
    writeIndex(["indexed-pack"]);

    await expect(getTemplate("no-such-template")).resolves.toBeNull();
    await expect(getTemplate("")).resolves.toBeNull();
    await expect(getTemplate("   ")).resolves.toBeNull();
    // Whitespace around a real id is trimmed rather than refused.
    await expect(getTemplate("  indexed-pack  ")).resolves.toMatchObject({
      id: "indexed-pack",
    });
  });

  it("still answers for a user template, which is never in the index", async () => {
    // The gallery scans user templates live, so gating on it must not make
    // an operator's own template ungettable.
    writeIndex(["indexed-pack"]);
    writeTemplate(path.join(home, ".1p", "agent-templates"), "mine", "Mine");
    resetTemplateRegistryCacheForTests();

    expect((await listSummaries()).map((s) => s.id).toSorted()).toEqual([
      "indexed-pack",
      "mine",
    ]);
    await expect(getTemplate("mine")).resolves.toMatchObject({
      id: "mine",
      source: "user",
    });
  });

  it("falls back with the gallery when there is no index at all", async () => {
    // No `_gallery-index.json`: `listSummaries` warns and scans everything, so
    // `get` must scan with it. Gating against an absent index would refuse
    // every bundled template on a dev box before the first `build:index`.
    expect((await listSummaries()).map((s) => s.id).toSorted()).toEqual([
      "culled-pack",
      "indexed-pack",
    ]);
    await expect(getTemplate("culled-pack")).resolves.toMatchObject({
      id: "culled-pack",
    });
  });
});
