import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_HOME_ENV } from "../../runtime/src/canon/env-names.js";

/**
 * The shipped gallery index must be built from BUNDLED templates only, whatever
 * is in the config home of the machine that builds it.
 *
 * `runtime/scripts/build-gallery-index.mjs` (a gateway build step since
 * chunk 23) bundles the template registry with
 * esbuild and runs its real loader to produce `templates/packs/_gallery-index.json`,
 * which ships inside the plugin. The registry loads four sources and a USER
 * template beats a bundled one of the same id -- that is the point at runtime,
 * and a hazard at build time. Two guards stand between a developer's
 * `~/.1p/agent-templates` and the artefact:
 *
 * 1. the script replaces the config-home resolver with a stub pointing at a
 *    directory that does not exist, so the loader never reads the real home;
 * 2. it filters to `source === "bundled"` before writing.
 *
 * Without the first, the second turns a local override into a DELETION: a user
 * template sharing a bundled id wins the merge, arrives tagged `user`, is
 * filtered out, and the bundled template it shadowed goes missing from the
 * shipped gallery. Nothing fails; the index is simply one template short.
 *
 * This test builds the index in a temporary home that contains exactly that
 * override, and asserts both bundled templates survive.
 */

const repoRoot = path.join(import.meta.dirname, "..", "..");

let home: string;
let bundled: string;
let indexOut: string;

function writeTemplate(dir: string, id: string, title: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${id}.md`),
    `---\ntitle: ${title}\ndomain: general\ndescription: ${title}\n---\n\n# ${title}\n`,
    "utf8",
  );
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "gallery-index-build-"));
  home = path.join(root, "home");
  bundled = path.join(root, "bundled");
  indexOut = path.join(root, "index.json");

  writeTemplate(bundled, "bundled-only", "Bundled Only");
  writeTemplate(bundled, "shared-id", "Bundled Shared");
  // The developer's own templates: one new, and one that SHADOWS a bundled id.
  // `.easy` is created, so the canon prefers it over `.openclaw`.
  writeTemplate(path.join(home, ".1p", "agent-templates"), "user-only", "User Only");
  writeTemplate(path.join(home, ".1p", "agent-templates"), "shared-id", "User Shadow");
});

afterEach(() => {
  rmSync(path.dirname(home), { recursive: true, force: true });
});

describe("the gallery index build", () => {
  it("carries every bundled template and none of the builder's own", () => {
    execFileSync(process.execPath, ["scripts/build-gallery-index.mjs"], {
      cwd: path.join(repoRoot, "runtime"),
      env: {
        ...process.env,
        PLAYER_ONE_HOME: home,
        // The legacy twin, composed from the canon pair.
        [PLAYER_ONE_HOME_ENV.legacy]: home,
        AGENCY_BUNDLED_TEMPLATES_DIR: bundled,
        AGENCY_GALLERY_INDEX_OUT: indexOut,
      },
      stdio: "pipe",
    });

    const index = JSON.parse(readFileSync(indexOut, "utf8")) as Array<{
      id: string;
      title: string;
      source: string;
    }>;
    const byId = new Map(index.map((entry) => [entry.id, entry]));

    // The builder's own template is absent, which the source filter alone
    // would achieve...
    expect(byId.has("user-only")).toBe(false);
    // ...and the bundled template it SHADOWS is still here, which only the
    // config-home stub achieves. Without it the override wins the merge,
    // arrives tagged `user`, is filtered out, and this entry disappears from
    // the shipped gallery with nothing failing.
    expect(byId.get("shared-id")).toMatchObject({
      title: "Bundled Shared",
      source: "bundled",
    });
    expect(byId.get("bundled-only")).toMatchObject({ source: "bundled" });
    expect(index.every((entry) => entry.source === "bundled")).toBe(true);
    expect(index).toHaveLength(2);
  }, 120_000);

  it("keeps the config-home resolver stubbed rather than resolving it for real", () => {
    // The behavioural check above proves the stub works today; this one names
    // the mechanism, so a refactor that drops the stub is caught at the line
    // that did it rather than by a missing template months later. It mirrors
    // the neighbouring assertion in truncate-for-model.test.ts, which pins the
    // opposite decision for the truncation helper.
    const script = readFileSync(
      path.join(repoRoot, "runtime/scripts/build-gallery-index.mjs"),
      "utf8",
    );

    expect(script).toMatch(/namespace: "player-one-paths-build-stub"/);
    expect(script).toMatch(/playerOneConfigHomePath/);
    // The registry imports the canon directly since chunk 08 moved it, so the
    // stub matches that module by PATH. Matching only the old plugin-sdk
    // subpath would leave the stub in the file and silently unused.
    expect(script).toMatch(/canon\[\\\\\/\]paths/);
  });
});
