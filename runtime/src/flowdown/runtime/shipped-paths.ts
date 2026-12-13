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
 * The Flowdown runtime JS directory (holds `flowdown-runtime.mjs`).
 *
 * Flowdown ships as a runtime asset (`<package root>/assets/flowdown/runtime/js`,
 * also copied into `dist/assets/flowdown/runtime/js` by both build lines). The
 * canon answer (`resolvePlayerOneFlowdownRuntimeJsDir`) comes first; the remaining
 * rungs resolve the same asset tree from compiled `dist/` depths, a source
 * checkout (`src/flowdown/runtime`), the container root `/app`, or `cwd`.
 *
 * The old plugin-era and repo-root rungs (`flowdown/runtime/js`,
 * `/app/team-orchestration/`, `$HOME/.1p/extensions/team-orchestration/`) are
 * retired so an unconverged host cannot resurrect a stale copy silently.
 */
export function flowdownRuntimeJsCandidates(
  context: ShippedPathContext & { fromCanon?: string },
): string[] {
  const { moduleDir, cwd, fromCanon } = context;
  const DIR = ["assets", "flowdown", "runtime", "js"];
  return [
    ...(fromCanon ? [fromCanon] : []),
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "..", ...DIR),
          nodePath.resolve(moduleDir, "..", "..", ...DIR),
          nodePath.resolve(moduleDir, "..", "..", "..", ...DIR),
        ]
      : []),
    nodePath.resolve("/app", ...DIR),
    nodePath.resolve("/app", "dist", ...DIR),
    nodePath.resolve(cwd, "runtime", ...DIR),
    nodePath.resolve(cwd, ...DIR),
  ];
}

/**
 * The Flowdown CLI entry (`flowdown.mjs`).
 *
 * Mirrors `flowdownRuntimeJsCandidates`: the canon path
 * (`resolvePlayerOneFlowdownCliPath`) comes first, followed by the same
 * runtime-asset rungs (`assets/flowdown/runtime/cli/flowdown.mjs`, plus
 * `dist/assets/flowdown/...`). Old plugin-era and repo-root rungs are retired.
 */
export function flowdownCliCandidates(
  context: ShippedPathContext & { fromCanon?: string },
): string[] {
  const { moduleDir, cwd, fromCanon } = context;
  const CLI = ["assets", "flowdown", "runtime", "cli", "flowdown.mjs"];
  return [
    ...(fromCanon ? [fromCanon] : []),
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "..", ...CLI),
          nodePath.resolve(moduleDir, "..", "..", ...CLI),
          nodePath.resolve(moduleDir, "..", "..", "..", ...CLI),
        ]
      : []),
    nodePath.resolve("/app", ...CLI),
    nodePath.resolve("/app", "dist", ...CLI),
    nodePath.resolve(cwd, "runtime", ...CLI),
    nodePath.resolve(cwd, ...CLI),
  ];
}

/**
 * Where the CLI caller lands when no candidate exists. Unlike the runtime-js
 * ladder this never answers "nothing": the spawn then fails with a missing
 * file, which names the path it wanted.
 */
export function flowdownCliFallbackPath(cwd: string): string {
  return nodePath.resolve(cwd, "runtime", "assets", "flowdown", "runtime", "cli", "flowdown.mjs");
}

/**
 * Roots holding the shipped agent backbones (each `<root>/<name>/artifact.mjs`).
 *
 * The backbones are bundled content and ship as runtime assets since ruling
 * R4 (`<package root>/assets/flow-backbones`), so every rung is a way of
 * reaching that one directory from a context: the compiled module sits inside
 * `dist/` (one or two levels deep, both bundle layouts observed) or at
 * `src/flowdown/runtime` in a checkout; the image's package root is `/app`;
 * a cwd at the repo root or the package root reaches it directly. The old
 * plugin-era rungs (`plugin/`, `/app/team-orchestration/`, the config-home
 * extension dir) are DEAD -- an unconverged deploy keeps husks there, and a
 * rung that still reached them would resurrect stale content silently.
 */
export function flowBackboneRootCandidates(context: ShippedPathContext & { fromEnv?: string }): string[] {
  const { moduleDir, cwd, fromEnv } = context;
  const DIR = ["assets", "flow-backbones"];
  return [
    ...(fromEnv ? [fromEnv] : []),
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "..", ...DIR),
          nodePath.resolve(moduleDir, "..", "..", ...DIR),
          nodePath.resolve(moduleDir, "..", "..", "..", ...DIR),
        ]
      : []),
    nodePath.resolve("/app", ...DIR),
    nodePath.resolve(cwd, "runtime", ...DIR),
    nodePath.resolve(cwd, ...DIR),
  ];
}

/**
 * The pass-2 semantic-lint SKILL.md, whose body IS the lint's rule set.
 *
 * This ladder was module-relative only until 2026-08-30, and it went dead on
 * mai when the compiler library moved into the runtime package: `__dirname`
 * became `.../player-one/dist/plugin-sdk`, no rung reached
 * `~/.1p/extensions/team-orchestration/skill-data/`, and every lint
 * answered "cannot complete semantic lint because 'flowdown-lint' is missing".
 * It was invisible because it is the one ladder the guard exempted, on the
 * grounds that it took its anchor as a parameter -- which made it TESTABLE and
 * not tested, a distinction the exemption quietly erased.
 *
 * Since ruling R4 the skill ships as a runtime asset
 * (`<package root>/assets/skill-data/flowdown-lint/SKILL.md`), and the ladder
 * mirrors `flowBackboneRootCandidates`: dist depths one and two (the mai scar
 * was a module at `dist/plugin-sdk`, which is the two-up rung), the source
 * checkout depth (`src/flowdown/lib`), the image root, and the two cwd shapes.
 */
export function pass2LintSkillCandidates(context: ShippedPathContext): string[] {
  const { moduleDir, cwd } = context;
  const SKILL = ["assets", "skill-data", "flowdown-lint", "SKILL.md"];
  return [
    ...(moduleDir
      ? [
          nodePath.resolve(moduleDir, "..", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", ...SKILL),
          nodePath.resolve(moduleDir, "..", "..", "..", ...SKILL),
        ]
      : []),
    nodePath.resolve("/app", ...SKILL),
    nodePath.resolve(cwd, "runtime", ...SKILL),
    nodePath.resolve(cwd, ...SKILL),
  ];
}
