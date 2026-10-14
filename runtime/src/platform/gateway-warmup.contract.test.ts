import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneDistDir } from "./dist-path.js";
import {
  diffJitiCache,
  ensureGatewayWarmup,
  getGatewayWarmupState,
  persistGatewayWarmupState,
  snapshotJitiCache,
} from "./gateway-warmup.js";

/**
 * Characterisation pins for the boot warm-up, written before chunk 11's
 * `loadModelCatalog` collapse (chunk 14's hand-in) touches it.
 *
 * Two of the three pieces the collapse moves had NO test of any kind:
 * `dist-path.ts` -- 34 lines, a three-tier fallback and a Windows path split --
 * and the jiti cache instrument, which is what the 2026-07 blockage is watched
 * with (`engram/concepts/problems/jiti-warmup-blockage.md`). The third,
 * two-graph identity, is already held by `gateway-warmup.plugin-graph.test.ts`.
 *
 * What is deliberately NOT exercised here: the ready branch. It writes
 * `/tmp/gateway-ready` and `/tmp/gateway-ready.json`, which are a contract with
 * `player-one-auth-http.ts` and the Dockerfile health probe and are deliberately NOT
 * state-dir paths -- so a test that reached that branch would clobber the real
 * marker on whatever machine ran it. The OWNERSHIP GUARD that stands in front
 * of it is pinned instead, on both functions, which is the assertion that keeps
 * the branch unreachable from anywhere that is not the runtime process.
 */

function fakeApi(isGateway: boolean | undefined) {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { process: isGateway === undefined ? undefined : { isGateway } },
  } as never;
}

describe("resolvePlayerOneDistDir", () => {
  it("prefers the `easy` package and never asks for `openclaw` when it resolves", () => {
    const asked: string[] = [];
    const dir = resolvePlayerOneDistDir((name) => {
      asked.push(name);
      return "/srv/app/node_modules/player-one/dist/index.js";
    });
    expect(asked).toEqual(["easy"]);
    expect(dir).toBe("/srv/app/node_modules/player-one/dist");
  });

  it("falls back to `openclaw` for an image built before the rename", () => {
    const asked: string[] = [];
    const dir = resolvePlayerOneDistDir((name) => {
      asked.push(name);
      if (name === "easy") {
        throw new Error("not found");
      }
      return "/srv/app/node_modules/player-one/dist/index.js";
    });
    expect(asked).toEqual(["easy", "openclaw"]);
    expect(dir).toBe("/srv/app/node_modules/player-one/dist");
  });

  it("falls back to the process entry point when no package name resolves", () => {
    const dir = resolvePlayerOneDistDir(() => {
      throw new Error("not found");
    }, "/opt/player-one/dist/1p.mjs");
    expect(dir).toBe("/opt/player-one/dist");
  });

  it("appends dist/ when the entry does not already sit in one", () => {
    // The rule that makes a native install work: an entry beside the package
    // root means dist is a child, not the directory itself.
    const dir = resolvePlayerOneDistDir(() => {
      throw new Error("not found");
    }, "/opt/player-one/1p.mjs");
    expect(dir).toBe("/opt/player-one/dist");
  });

  it("falls back to the Docker path when there is no entry point either", () => {
    expect(
      resolvePlayerOneDistDir(() => {
        throw new Error("not found");
      }),
    ).toBe("/app/dist");
  });

  it("uses win32 path semantics for a Windows entry, and posix for everything else", () => {
    expect(
      resolvePlayerOneDistDir(() => {
        throw new Error("no");
      }, "C:\\easy\\dist\\1p.mjs"),
    ).toBe("C:\\easy\\dist");
    expect(
      resolvePlayerOneDistDir(() => {
        throw new Error("no");
      }, "/opt/player-one/dist/1p.mjs"),
    ).toBe("/opt/player-one/dist");
  });
});

describe("the jiti cache instrument", () => {
  let tmpDir: string;
  let cacheDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "warmup-jiti-"));
    // The candidate `snapshotJitiCache` derives from a dist directory:
    // <dist>/../node_modules/.cache/jiti. This is the k8s shape, where the
    // cache lives in the image layer beside the package rather than in /tmp.
    cacheDir = path.join(tmpDir, "node_modules", ".cache", "jiti");
    fs.mkdirSync(cacheDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function distDir(): string {
    return path.join(tmpDir, "dist");
  }

  it("finds the cache directory derived from the dist path", () => {
    fs.writeFileSync(path.join(cacheDir, "a.js"), "//");
    const snap = snapshotJitiCache(distDir());
    expect(snap.dirs).toContain(fs.realpathSync(cacheDir));
    expect([...snap.files].some((f) => f.endsWith("a.js"))).toBe(true);
  });

  it("reports only the files that appeared between the two snapshots, by basename and sorted", () => {
    fs.writeFileSync(path.join(cacheDir, "pre.js"), "//");
    const before = snapshotJitiCache(distDir());
    fs.writeFileSync(path.join(cacheDir, "zeta.js"), "//");
    fs.writeFileSync(path.join(cacheDir, "alpha.js"), "//");
    const stats = diffJitiCache(before, snapshotJitiCache(distDir()));

    expect(stats.compiledDuringWarmup).toEqual(["alpha.js", "zeta.js"]);
    expect(stats.preExisting).toBe(before.files.size);
    expect(stats.dirs).toContain(fs.realpathSync(cacheDir));
  });

  it("reports nothing compiled when the cache is already warm, which is the healthy boot", () => {
    fs.writeFileSync(path.join(cacheDir, "pre.js"), "//");
    const before = snapshotJitiCache(distDir());
    const stats = diffJitiCache(before, snapshotJitiCache(distDir()));
    expect(stats.compiledDuringWarmup).toEqual([]);
  });

  it("skips a candidate that does not exist rather than throwing", () => {
    // Deployments differ in where jiti writes; an absent candidate is normal.
    const snap = snapshotJitiCache(path.join(tmpDir, "no-such-dist"));
    expect(snap.dirs).not.toContain(path.join(tmpDir, "no-such-dist"));
    expect(() => snapshotJitiCache(undefined)).not.toThrow();
  });

  it("dedupes candidates that realpath to the same directory", () => {
    // Not a hypothetical: on Linux `os.tmpdir()` IS `/tmp`, so two of the four
    // candidates are literally the same string on every boot, and start.sh
    // symlinked /tmp/jiti into the image layer until 0.3.247, so a third could
    // realpath onto it too. A
    // double count would make `preExisting` -- the denominator the blockage is
    // read against -- a lie.
    const snap = snapshotJitiCache(distDir());
    expect(new Set(snap.dirs).size).toBe(snap.dirs.length);

    // And the dedupe is doing work rather than passing on an empty list: point
    // two distinct candidate paths at ONE directory through a symlink and take
    // the snapshot twice, once via each.
    const real = path.join(tmpDir, "real-cache");
    fs.mkdirSync(path.join(real, "node_modules", ".cache", "jiti"), { recursive: true });
    fs.writeFileSync(path.join(real, "node_modules", ".cache", "jiti", "x.js"), "//");
    const alias = path.join(tmpDir, "alias-cache");
    fs.symlinkSync(real, alias, "dir");

    const viaReal = snapshotJitiCache(path.join(real, "dist"));
    const viaAlias = snapshotJitiCache(path.join(alias, "dist"));
    const cacheOf = (dirs: string[]) => dirs.filter((d) => d.includes("real-cache"));
    // Both routes resolve to the SAME realpath, so the recorded directory and
    // the file count are identical whichever candidate got there first.
    expect(cacheOf(viaAlias.dirs)).toEqual(cacheOf(viaReal.dirs));
    expect(cacheOf(viaReal.dirs)).toHaveLength(1);
    expect(viaAlias.files.size).toBe(viaReal.files.size);
  });
});

describe("the readiness ownership guard", () => {
  const saved = new Map<string, unknown>();

  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    for (const key of ["__gatewayWarmupState", "__gatewayReady", "__gatewayWarmupPromise"]) {
      saved.set(key, g[key]);
      delete g[key];
    }
  });

  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete g[key];
      } else {
        g[key] = value;
      }
    }
    saved.clear();
  });

  it("starts idle", () => {
    expect(getGatewayWarmupState()).toEqual({ status: "idle" });
  });

  it("returns the SAME state object on repeated reads, so callers share one record", () => {
    expect(getGatewayWarmupState()).toBe(getGatewayWarmupState());
  });

  it.each([
    ["a utility process", false],
    ["a process with no runtime role at all", undefined],
  ])("persist does nothing for %s -- no global, no file", (_label, isGateway) => {
    // Readiness belongs to the runtime process. This guard is the only thing
    // standing between an accidental utility-process call and BOTH the global
    // and the two /tmp contract files.
    persistGatewayWarmupState({ status: "ready", finishedAt: "2026-01-01T00:00:00.000Z" }, fakeApi(isGateway));
    expect((globalThis as Record<string, unknown>).__gatewayWarmupState).toBeUndefined();
    expect(getGatewayWarmupState()).toEqual({ status: "idle" });
  });

  it("persist with no api at all is also a no-op", () => {
    persistGatewayWarmupState({ status: "ready" });
    expect(getGatewayWarmupState()).toEqual({ status: "idle" });
  });

  it.each([
    ["a utility process", false],
    ["a process with no runtime role at all", undefined],
  ])("ensureGatewayWarmup resolves immediately for %s and touches nothing", async (_l, isGateway) => {
    const api = fakeApi(isGateway);
    await expect(ensureGatewayWarmup(api)).resolves.toBeUndefined();
    const g = globalThis as Record<string, unknown>;
    expect(g.__gatewayWarmupPromise).toBeUndefined();
    expect(g.__gatewayReady).toBeUndefined();
    expect(getGatewayWarmupState()).toEqual({ status: "idle" });
    expect((api as unknown as { logger: { info: ReturnType<typeof vi.fn> } }).logger.info).not.toHaveBeenCalled();
  });
});
