import fsReal from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { clearConfigSnapshotCache, createConfigIO } from "./io.js";

// Stat-validated source-snapshot cache: an unchanged config file (same mtime+size)
// must skip the read+parse+validate pipeline; any write (mtime change) or
// clearConfigCache() must force a fresh read. Asserted by counting readFileSync
// calls through a fake fs -- deterministic, no timing/mtime-precision flakiness.
describe("config snapshot cache (stat-validated)", () => {
  const CONFIG_PATH = "/fake/.openclaw/openclaw.json";

  beforeEach(() => {
    clearConfigSnapshotCache();
  });

  type FakeState = { raw: string; mtimeMs: number; size: number; reads: number };

  function makeFakeFs(state: FakeState, opts?: { statSync?: boolean }) {
    const base: Record<string, unknown> = {
      existsSync: () => true,
      readFileSync: () => {
        state.reads += 1;
        return state.raw;
      },
      readdirSync: () => [],
    };
    if (opts?.statSync !== false) {
      base.statSync = () => ({ mtimeMs: state.mtimeMs, size: state.size });
    }
    return base as unknown as typeof fsReal;
  }

  function makeIo(state: FakeState, env?: Record<string, string>) {
    return createConfigIO({
      fs: makeFakeFs(state),
      env: { OPENCLAW_CONFIG_PATH: CONFIG_PATH, ...env } as NodeJS.ProcessEnv,
    });
  }

  it("serves unchanged reads from cache while write snapshots bypass it", async () => {
    const raw = JSON.stringify({});
    const state: FakeState = { raw, mtimeMs: 1000, size: raw.length, reads: 0 };
    const io = makeIo(state);

    const a = await io.readConfigFileSnapshot();
    expect(a.valid).toBe(true);
    expect(state.reads).toBe(1); // first call: cache miss -> one read

    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(1); // unchanged stat: cache hit -> no extra read

    // A write-authority snapshot deliberately bypasses the cache so its source
    // identity is based on a fresh filesystem read.
    await io.readConfigFileSnapshotForWrite();
    expect(state.reads).toBe(2);

    // A write advances mtime -> cache key mismatch -> fresh read.
    state.mtimeMs = 2000;
    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(3);

    // Same stat again -> hit.
    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(3);

    // Explicit invalidation (what writeConfigFile calls on an in-process write).
    clearConfigSnapshotCache();
    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(4);
  });

  it("returns independent objects per read so a consumer cannot mutate the cache", async () => {
    const raw = JSON.stringify({});
    const state: FakeState = { raw, mtimeMs: 1000, size: raw.length, reads: 0 };
    const io = makeIo(state);

    const first = await io.readConfigFileSnapshot();
    (first.config as Record<string, unknown>).injected = "mutated";

    const second = await io.readConfigFileSnapshot();
    expect(state.reads).toBe(1); // still a cache hit
    expect((second.config as Record<string, unknown>).injected).toBeUndefined();
  });

  it("disables the cache when statSync is unavailable (test fakes)", async () => {
    const raw = JSON.stringify({});
    const state: FakeState = { raw, mtimeMs: 1000, size: raw.length, reads: 0 };
    const io = createConfigIO({
      fs: makeFakeFs(state, { statSync: false }),
      env: { OPENCLAW_CONFIG_PATH: CONFIG_PATH } as NodeJS.ProcessEnv,
    });

    await io.readConfigFileSnapshot();
    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(2); // no statSync -> no cache -> two reads
  });

  it("respects OPENCLAW_DISABLE_CONFIG_CACHE", async () => {
    const raw = JSON.stringify({});
    const state: FakeState = { raw, mtimeMs: 1000, size: raw.length, reads: 0 };
    const io = makeIo(state, { OPENCLAW_DISABLE_CONFIG_CACHE: "1" });

    await io.readConfigFileSnapshot();
    await io.readConfigFileSnapshot();
    expect(state.reads).toBe(2); // disabled -> two reads
  });
});
