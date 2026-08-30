import { describe, it, expect } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeUrl from "node:url";

/**
 * A path ladder anchored on the module that probes it makes its answer a
 * function of where that file SITS, so moving the file changes what it finds.
 * That has now cost this programme three times: #584 (the Entry Point
 * validator unreachable from /app/team-orchestration), the artifact runner's
 * move out of plugin/src, and the provider supervisor's move behind it -- and
 * when the ladders were gathered it turned out the CLI one had been COPIED into
 * two modules that had already drifted apart.
 *
 * So there is one home for them, `flowdown/runtime/shipped-paths.ts`, where
 * each is pure over its anchor and can be pinned rung by rung. This guard
 * exists so a fourth copy cannot land somewhere else unnoticed.
 */

const REPO_ROOT = nodeUrl.fileURLToPath(new URL("../../", import.meta.url));
const LADDER_HOME = "easyclaw/src/flowdown/runtime/shipped-paths.ts";

/**
 * There are no exemptions, and there was one until 2026-08-30. `lib/pass2.ts`
 * was let through on the grounds that it took its anchor as a parameter, which
 * is the same discipline reached another way. It was not: taking a parameter
 * made the ladder TESTABLE, not tested, and under that exemption it went dead
 * on mai for every semantic lint while this guard stayed green. Parameterised
 * is not pinned. If a file needs to be listed here again, pin its rungs first
 * and say which incident the exemption is worth.
 */
const ALREADY_PARAMETERISED = new Set<string>();

function sourceFiles(): string[] {
  const roots = ["plugin/src", "easyclaw/src/flowdown"];
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(nodePath.join(REPO_ROOT, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(rel);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        out.push(rel);
      }
    }
  };
  roots.forEach(walk);
  return out;
}

/** Does this file derive a directory from its own module location? */
function anchorsOnItsOwnLocation(source: string): boolean {
  return (
    /fileURLToPath\(\s*import\.meta\.url\s*\)/u.test(source) ||
    /typeof\s+__dirname\s*===\s*"string"/u.test(source)
  );
}

/**
 * A ladder is two or more `resolve(<module-anchor>, ...)` rungs. One is a
 * single known location, which is not the failure mode -- the failure mode is a
 * list of guesses whose order decides the answer.
 */
function moduleRelativeRungs(source: string): number {
  return (source.match(/resolve\(\s*(?:context\.)?(?:moduleDir|baseDir|moduleDirectory\(\))\s*,/gu)
    ?? []).length;
}

describe("the shipped-asset path ladders", () => {
  it("live in exactly one module", () => {
    const offenders = sourceFiles().filter((rel) => {
      if (rel === LADDER_HOME || ALREADY_PARAMETERISED.has(rel)) return false;
      const source = nodeFs.readFileSync(nodePath.join(REPO_ROOT, rel), "utf8");
      return anchorsOnItsOwnLocation(source) && moduleRelativeRungs(source) > 1;
    });
    expect(
      offenders,
      `these build a module-relative path ladder of their own; import the candidates from ${LADDER_HOME} instead`,
    ).toEqual([]);
  });

  /**
   * The control: the detector must actually fire, or the assertion above is
   * satisfied by a regex that matches nothing.
   */
  it("would catch a ladder built anywhere else", () => {
    const fabricated = [
      'const moduleDir = nodePath.dirname(fileURLToPath(import.meta.url));',
      'const candidates = [',
      '  nodePath.resolve(moduleDir, "flowdown", "x.mjs"),',
      '  nodePath.resolve(moduleDir, "..", "flowdown", "x.mjs"),',
      "];",
    ].join("\n");
    expect(anchorsOnItsOwnLocation(fabricated)).toBe(true);
    expect(moduleRelativeRungs(fabricated)).toBeGreaterThan(1);
  });

  it("finds the ladder home itself, so the walk really reaches it", () => {
    expect(sourceFiles()).toContain(LADDER_HOME);
    const home = nodeFs.readFileSync(nodePath.join(REPO_ROOT, LADDER_HOME), "utf8");
    expect(moduleRelativeRungs(home)).toBeGreaterThan(1);
  });
});
