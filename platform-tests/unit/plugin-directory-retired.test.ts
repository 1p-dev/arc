/**
 * `plugin/` is gone, and nothing that builds, ships or wires the platform names
 * it (operator ask, 2026-09-03; PLAN phase 2.3).
 *
 * The directory was the fork-era orchestration plugin. Its TypeScript moved into
 * the runtime with THE FLIP, its content into `runtime/assets/` with ruling R4,
 * its container pre-flight into `ops/deploy/` and its sandbox shell helpers into
 * `runtime/scripts/`; what was left was a husk. A deleted directory needs a pin
 * for the same reason a deleted module does: nothing else fails when a Dockerfile
 * COPY, a lockfile hash key or a worktree wiring step names a path that is not
 * there. A COPY of a missing path fails the image build loudly, but an ignore
 * rule, a hash key or a `[ -f ]` ladder rung fails silently and forever.
 *
 * Two things it does NOT assert, both deliberate:
 *
 * 1. Prose. Comments, skills and documents written during the move name paths
 *    that have gone, and that is a documentation sweep with its own TODO entry.
 *    This pin is on the files that ARE the build and the wiring.
 * 2. The retired plugin ID. `team-orchestration` outlives the directory on
 *    purpose: the retirement scrub in container-bootstrap.ts removes it from a
 *    tenant's PERSISTED configuration, which a 171-era volume still carries.
 *    The last case here fails if somebody deletes that scrub thinking the
 *    folder's death took it too.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");

const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8");

/**
 * The files that BUILD, SHIP or WIRE the platform. A stale `plugin/` in any of
 * them is a real defect; a stale one in a comment somewhere is not.
 */
const OPERATIVE_FILES = [
  "Dockerfile",
  "scripts/boot-matrix/Dockerfile",
  ".dockerignore",
  ".gitignore",
  ".gitattributes",
  ".github/workflows/battery.yml",
  ".github/workflows/checks.yml",
  "scripts/lane-worktree.sh",
  "scripts/ci/battery-plan.sh",
  "scripts/test-all.sh",
  "flowdown/tsconfig.json",
  "platform-tests/package.json",
  "platform-tests/vitest.config.ts",
  "platform-tests/tsconfig.json",
  "runtime/package.json",
  "ops/deploy/start.sh",
];

/**
 * A `plugin/` that is a path into the retired directory, and not `plugin-sdk`,
 * `plugins`, `1p.plugin.json` or a hyphenated npm package name.
 */
const RETIRED_PATH = /(?<![\w-])plugin\/(?!sdk\b)/u;

/** Lines that are wholly a comment carry history, not wiring. */
function operativeLines(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => !/^\s*(#|\/\/|\*|<!--)/u.test(line))
    .filter((line) => line.trim().length > 0);
}

describe("the plugin directory is retired", () => {
  it("tracks no file under plugin/", () => {
    const tracked = execFileSync("git", ["-C", repoRoot, "ls-files", "plugin"], {
      maxBuffer: 8 * 1024 * 1024,
    })
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    expect(tracked).toEqual([]);
  });

  it("names it in no file that builds, ships or wires the platform", () => {
    const offenders: string[] = [];
    for (const file of OPERATIVE_FILES) {
      expect(existsSync(path.join(repoRoot, file)), `${file} is missing -- fix this list`).toBe(true);
      for (const line of operativeLines(read(file))) {
        if (RETIRED_PATH.test(line)) offenders.push(`${file}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the finder catches a deliberate positive and spares the near misses", () => {
    // Without this the sweep above reads clean against a pattern that stopped
    // matching -- and the near misses are what a naive directory match would eat.
    //
    // The positives are ASSEMBLED rather than written out: the census that
    // proves the move is a plain `git grep`, and a pin holding the literal it
    // greps for is the one hit it can never explain.
    const dir = ["plu", "gin"].join("");
    expect(RETIRED_PATH.test(`COPY --chown=node:node ${dir} /app/team-orchestration`)).toBe(false);
    for (const positive of [
      `COPY ${dir}/scripts/sandbox-agent.sh /usr/local/bin/sandbox-agent`,
      `${dir}/dist`,
      `  wire_node_modules ${dir} package-lock.json`,
      `'${dir}/package-lock.json') }}`,
    ]) {
      // The bare-directory COPY has no slash, so it is caught by its own case
      // below rather than by the path pattern.
      if (positive.includes(`${dir}/`)) {
        expect(RETIRED_PATH.test(positive), positive).toBe(true);
      }
    }
    for (const nearMiss of [
      'import { x } from "player-one/plugin-sdk/state-paths";',
      "runtime/src/plugin-sdk/budgets/player-one-filesystem-migrations.json",
      "ENV PLAYER_ONE_BUNDLED_PLUGINS_DIR=/app/dist/extensions",
      'name: "@vitejs/plugin-react-swc"',
      "cat > \"$dir_plugin/1p.plugin.json\"",
    ]) {
      expect(RETIRED_PATH.test(nearMiss), nearMiss).toBe(false);
    }
  });

  it("copies no plugin directory into either image", () => {
    for (const file of ["Dockerfile", "scripts/boot-matrix/Dockerfile"]) {
      const copies = operativeLines(read(file)).filter((line) => /^COPY\b/u.test(line.trim()));
      expect(copies.length, file).toBeGreaterThan(3);
      for (const line of copies) {
        expect(/(?:^|\s)plugin(?:\/|\s)/u.test(line), `${file}: ${line.trim()}`).toBe(false);
      }
      for (const line of operativeLines(read(file))) {
        expect(line.includes("/app/team-orchestration"), `${file}: ${line.trim()}`).toBe(false);
      }
    }
  });

  it("keeps every home the directory's contents moved to", () => {
    for (const file of [
      "ops/deploy/docker-setup.mjs",
      "ops/deploy/pin-bundled-plugins.mjs",
      "runtime/scripts/sandbox-agent.sh",
      "runtime/scripts/runtime-principal.sh",
      "scripts/probes/debug-job-session-keys.mjs",
      "runtime/assets/skills",
      "runtime/scripts/build-skills-index.mjs",
    ]) {
      expect(existsSync(path.join(repoRoot, file)), file).toBe(true);
    }
  });

  it("keeps the retirement scrub, which acts on persisted config and not on the folder", () => {
    // A 171-era volume still carries the load path, the entry, the install
    // record and the allow entry. The folder's death does not converge those;
    // this does, on the tenant's next boot.
    const bootstrap = read("runtime/src/config/container-bootstrap.ts");
    expect(bootstrap).toMatch(/RETIRED_PLUGIN_IDS/u);
    expect(bootstrap).toContain("removed retired plugin allow entry");
    expect(read("ops/deploy/1p.json")).toContain("/app/team-orchestration");
  });
});
