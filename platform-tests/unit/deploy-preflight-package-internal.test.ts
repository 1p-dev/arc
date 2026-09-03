/**
 * The container pre-flight resolves nothing outside the runtime package
 * (verify-61 item 2, plugin-migration chunk 23; the deploy-40 / #584 class).
 *
 * `ops/deploy/` ships into the image as `/app/deploy`, beside `start.sh`, and
 * `/app` is the runtime package and nothing else: no repository root, no
 * sibling `runtime/`, no `planning/`. So a pre-flight step that resolves
 * `../runtime/...` or a repoRoot-anchored path runs fine on a dev checkout and
 * dies only inside the image, which is how the gallery and avatar-pool index
 * builders failed before they became gateway build steps (`runtime/scripts/`,
 * `pnpm build:asset-indexes`).
 *
 * This guard was `plugin-scripts-package-internal.test.ts` and watched the
 * retired plugin package for the same reason. It follows the pre-flight to its new
 * home; the exemption list it carried died with the one-shot content scripts,
 * so there is no exemption list any more and a new escape has nowhere to hide.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const deployDir = path.join(repoRoot, "ops", "deploy");

const ESCAPE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'a "..", ".." resolve above the package', regex: /"\.\."\s*,\s*"\.\."/ },
  { name: "a ../.. path literal", regex: /\.\.\/\.\./ },
  { name: "a ../runtime reach", regex: /\.\.\/runtime/ },
  {
    name: "a sibling-package segment beside a ..",
    regex: /"\.\."\s*,\s*"(?:runtime|planning|ui|ops|platform-tests)"/,
  },
  { name: "a repoRoot-anchored path", regex: /(?:join|resolve)\([^)\n]*\brepoRoot\b/ },
];

function preflightScripts(): string[] {
  return fs
    .readdirSync(deployDir)
    .filter((name) => name.endsWith(".mjs"))
    .toSorted();
}

describe("the container pre-flight stays package-internal", () => {
  it("scans the scripts the image actually runs (vacuity guard)", () => {
    // start.sh runs docker-setup.mjs, which imports pin-bundled-plugins.mjs.
    // Naming both here means an empty or mis-rooted scan cannot pass silently.
    expect(preflightScripts()).toEqual(["docker-setup.mjs", "pin-bundled-plugins.mjs"]);

    // The patterns still catch an escape, so a regex that stopped matching
    // cannot pass everything. This is the shape the deleted one-shots had.
    const escapee = [
      'const repoRoot = path.resolve(SCRIPT_DIR, "..", "..");',
      'const packs = path.join(repoRoot, "plugin", "templates", "packs");',
    ].join("\n");
    expect(ESCAPE_PATTERNS.filter(({ regex }) => regex.test(escapee)).map((p) => p.name)).toEqual([
      'a "..", ".." resolve above the package',
      "a repoRoot-anchored path",
    ]);
  });

  it("resolves nothing outside the package in any pre-flight script", () => {
    for (const name of preflightScripts()) {
      const text = fs.readFileSync(path.join(deployDir, name), "utf-8");
      for (const { name: what, regex } of ESCAPE_PATTERNS) {
        expect(
          regex.test(text),
          `ops/deploy/${name} carries ${what} -- the image ships this at /app/deploy, where the target does not exist (deploy 40 / #584 class). Package-internal inputs only; a cross-package build step belongs in runtime/scripts/.`,
        ).toBe(false);
      }
    }
  });

  it("keeps the two index builders on the gateway side", () => {
    for (const name of ["build-gallery-index.mjs", "build-avatar-pool-index.mjs"]) {
      expect(fs.existsSync(path.join(repoRoot, "runtime", "scripts", name))).toBe(true);
    }
  });
});
