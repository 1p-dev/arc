import { defineConfig } from "vitest/config";
import baseConfig from "./vitest.config.ts";

function normalizePathPattern(value: string): string {
  return value.replaceAll("\\", "/");
}

function relativizeScopedPattern(value: string, dir: string): string {
  const normalizedValue = normalizePathPattern(value);
  const normalizedDir = normalizePathPattern(dir).replace(/\/+$/u, "");
  if (!normalizedDir) {
    return normalizedValue;
  }
  if (normalizedValue === normalizedDir) {
    return ".";
  }
  const prefix = `${normalizedDir}/`;
  return normalizedValue.startsWith(prefix)
    ? normalizedValue.slice(prefix.length)
    : normalizedValue;
}

function relativizeScopedPatterns(values: string[], dir?: string): string[] {
  if (!dir) {
    return values.map(normalizePathPattern);
  }
  return values.map((value) => relativizeScopedPattern(value, dir));
}

/**
 * Isolation is ON by default, because a shared worker reports failures that are
 * not real.
 *
 * Files batched into one fork share a module registry, so a `vi.mock` factory
 * that replaces a module wholesale drops every export it does not list and
 * breaks whichever sibling lands in the same fork -- often in another
 * directory. `test/non-isolated-runner.ts` was written to mirror the cleanup
 * that isolate mode does for us, and it is thorough: fake timers, stubs, spies,
 * modules, the mocker and the evaluated-module map. It still is not enough.
 *
 * Measured 2026-08-13 on `src/agents`: non-isolated reported 485 failures in
 * 141s, isolated reported 209 in 1017s. **276 of those failures, 57%, did not
 * exist.** The same ratio held on a smaller sample (`src/agents/tools`: 18
 * failures against 8). A suite that invents more than half its failures cannot
 * be used to tell a regression from noise, which is how ~94 known failures came
 * to be normalised in a baseline document rather than fixed -- and how a
 * data-retention defect and a quota leak sat in it undetected.
 *
 * The cost is real: roughly 7x wall clock on that lane. Pay it by default and
 * opt out deliberately for local iteration with `OPENCLAW_TEST_NO_ISOLATE=1`,
 * rather than the other way round. Shard CI (`OPENCLAW_TEST_SHARDS`) if the
 * total matters more than the machine time.
 */
export function resolveVitestIsolation(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const optOut =
    env.OPENCLAW_TEST_NO_ISOLATE === "1" ||
    env.OPENCLAW_TEST_NO_ISOLATE === "true" ||
    env.OPENCLAW_TEST_ISOLATE === "0" ||
    env.OPENCLAW_TEST_ISOLATE === "false";
  return !optOut;
}

export function createScopedVitestConfig(
  include: string[],
  options?: {
    dir?: string;
    env?: Record<string, string | undefined>;
    exclude?: string[];
    pool?: "threads" | "forks";
    passWithNoTests?: boolean;
  },
) {
  const base = baseConfig as unknown as Record<string, unknown>;
  const baseTest =
    (
      baseConfig as {
        test?: {
          dir?: string;
          exclude?: string[];
          pool?: "threads" | "forks";
          passWithNoTests?: boolean;
        };
      }
    ).test ?? {};
  const scopedDir = options?.dir;
  const exclude = relativizeScopedPatterns(
    [...(baseTest.exclude ?? []), ...(options?.exclude ?? [])],
    scopedDir,
  );
  const isolate = resolveVitestIsolation(options?.env);

  return defineConfig({
    ...base,
    test: {
      ...baseTest,
      isolate,
      runner: "./test/non-isolated-runner.ts",
      ...(scopedDir ? { dir: scopedDir } : {}),
      include: relativizeScopedPatterns(include, scopedDir),
      exclude,
      ...(options?.pool ? { pool: options.pool } : {}),
      ...(options?.passWithNoTests !== undefined
        ? { passWithNoTests: options.passWithNoTests }
        : {}),
    },
  });
}
