/**
 * Where the shipped Flowdown assets are looked for, as data.
 *
 * Every ladder here probes a list of candidate paths, and the first rungs are
 * relative to the module doing the probing. That makes each answer a function
 * of where its caller SITS, which is why moving a file changes what it finds --
 * the fault behind #584 (the Entry Point validator unreachable from
 * /app/team-orchestration) and behind the artifact runner's move out of
 * plugin/src, where the module-relative rungs silently stopped reaching the
 * repository's own flowdown/ and the answer fell through to the working
 * directory.
 *
 * So the ladders are pure over their context and live in one place:
 *
 *   - they can be pinned rung by rung, including the bare-metal $HOME rung that
 *     nothing else can reach in a test, because a checkout always satisfies an
 *     earlier one;
 *   - a reader can see all three at once and notice, as was noticed when this
 *     file was written, that the CLI ladder had been copied into two modules
 *     that then drifted apart;
 *   - `shipped-paths-are-the-one-ladder.test.ts` can assert no fourth copy
 *     lands somewhere else.
 *
 * Callers keep their own thin resolver: the probe (`existsSync` of a marker)
 * and the fallback differ per asset, and those are the caller's business.
 */

import * as nodePath from "node:path";

/** What a ladder is anchored on. Passed in rather than read, so it is testable. */
export interface ShippedPathContext {
  /** The directory the probing module is loaded from, or null outside a CJS graph. */
  moduleDir: string | null;
  /** `$HOME`; the bare-metal install lives under it. */
  home: string;
  cwd: string;
}

/**
 * This module sits at easyclaw/src/flowdown/runtime, so the repository root is
 * four levels up. Named once rather than spelled out in each ladder: when this
 * file moves, this is the single line that has to change.
 */
const REPO_ROOT_FROM_MODULE = ["..", "..", "..", ".."];

/** The Flowdown runtime JS directory (holds `flowdown-runtime.mjs`). */
export function flowdownRuntimeJsCandidates(context: ShippedPathContext): string[] {
  const { moduleDir, home, cwd } = context;
  return [
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "flowdown", "runtime", "js"),
          nodePath.resolve(moduleDir, "..", "flowdown", "runtime", "js"),
          nodePath.resolve(moduleDir, "..", "..", "flowdown", "runtime", "js"),
          nodePath.resolve(moduleDir, ...REPO_ROOT_FROM_MODULE, "flowdown", "runtime", "js"),
        ]
      : []),
    nodePath.resolve("/app", "team-orchestration", "flowdown", "runtime", "js"),
    nodePath.resolve(home, ".openclaw", "extensions", "team-orchestration", "flowdown", "runtime", "js"),
    nodePath.resolve(cwd, "flowdown", "runtime", "js"),
    nodePath.resolve(cwd, "..", "flowdown", "runtime", "js"),
    nodePath.resolve(cwd, "..", "..", "flowdown", "runtime", "js"),
  ];
}

/** The Flowdown CLI entry (`flowdown.mjs`). */
export function flowdownCliCandidates(context: ShippedPathContext): string[] {
  const { moduleDir, home, cwd } = context;
  return [
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "flowdown", "flowdown.mjs"),
          nodePath.resolve(moduleDir, "..", "flowdown", "flowdown.mjs"),
          nodePath.resolve(moduleDir, "..", "..", "flowdown", "flowdown.mjs"),
          nodePath.resolve(moduleDir, "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
          nodePath.resolve(
            moduleDir,
            ...REPO_ROOT_FROM_MODULE,
            "flowdown",
            "runtime",
            "cli",
            "flowdown.mjs",
          ),
        ]
      : []),
    nodePath.resolve("/app", "team-orchestration", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(
      home,
      ".openclaw",
      "extensions",
      "team-orchestration",
      "flowdown",
      "runtime",
      "cli",
      "flowdown.mjs",
    ),
    nodePath.resolve(home, ".openclaw", "extensions", "team-orchestration", "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(cwd, "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(cwd, "flowdown", "flowdown.mjs"),
    nodePath.resolve(cwd, "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(cwd, "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(cwd, "..", "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
  ];
}

/**
 * Where the CLI caller lands when no candidate exists. Unlike the runtime-js
 * ladder this never answers "nothing": the spawn then fails with a missing
 * file, which names the path it wanted.
 */
export function flowdownCliFallbackPath(cwd: string): string {
  return nodePath.resolve(cwd, "flowdown", "runtime", "cli", "flowdown.mjs");
}

/** Roots holding the shipped agent backbones (each `<root>/<name>/artifact.mjs`). */
export function flowBackboneRootCandidates(
  context: ShippedPathContext & { fromEnv?: string },
): string[] {
  const { moduleDir, home, cwd, fromEnv } = context;
  return [
    ...(fromEnv ? [fromEnv] : []),
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "flow-backbones"),
          nodePath.resolve(moduleDir, "..", "flow-backbones"),
          nodePath.resolve(moduleDir, "..", "..", "flow-backbones"),
          nodePath.resolve(moduleDir, ...REPO_ROOT_FROM_MODULE, "plugin", "flow-backbones"),
        ]
      : []),
    nodePath.resolve("/app", "team-orchestration", "flow-backbones"),
    nodePath.resolve(home, ".openclaw", "extensions", "team-orchestration", "flow-backbones"),
    nodePath.resolve(cwd, "plugin", "flow-backbones"),
    nodePath.resolve(cwd, "flow-backbones"),
  ];
}

/**
 * The pass-2 semantic-lint SKILL.md, whose body IS the lint's rule set.
 *
 * This ladder was module-relative only until 2026-08-30, and it went dead on
 * mai when the compiler library moved into the gateway package: `__dirname`
 * became `.../openclaw/dist/plugin-sdk`, no rung reached
 * `~/.openclaw/extensions/team-orchestration/skill-data/`, and every lint
 * answered "cannot complete semantic lint because 'flowdown-lint' is missing".
 * It was invisible because it is the one ladder the guard exempted, on the
 * grounds that it took its anchor as a parameter -- which made it TESTABLE and
 * not tested, a distinction the exemption quietly erased.
 *
 * The module-relative rungs are unchanged and still first, so every layout that
 * resolved before resolves the same way. What is added is the pair the other
 * three ladders have had all along: the image root and the operator's home.
 */
export function pass2LintSkillCandidates(context: ShippedPathContext): string[] {
  const { moduleDir, home, cwd } = context;
  const SKILL = ["skill-data", "flowdown-lint", "SKILL.md"];
  return [
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "..", ...SKILL),
          // The library sits at easyclaw/src/flowdown/lib in a checkout, so the
          // plugin's skill-data is four levels up. (It was two when the library
          // lived at the repository root; that entry stays below for the
          // bundled layouts whose depth did not change.)
          nodePath.resolve(moduleDir, "..", "..", "..", "..", "plugin", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", "plugin", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", "..", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", "skills", "flowdown-lint", "SKILL.md"),
          nodePath.resolve(moduleDir, "..", "..", "..", "skills", "flowdown-lint", "SKILL.md"),
        ]
      : []),
    // The container layout.
    nodePath.resolve("/app", "team-orchestration", ...SKILL),
    // The bare-metal layout. This is the rung mai needs, and the one whose
    // absence made every semantic lint fail there.
    nodePath.resolve(home, ".openclaw", "extensions", "team-orchestration", ...SKILL),
    nodePath.resolve(cwd, "plugin", ...SKILL),
    nodePath.resolve(cwd, ...SKILL),
  ];
}
