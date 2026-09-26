import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayWarmupHost } from "./gateway-warmup.js";

/**
 * The readiness files across a warm-up's life (#716).
 *
 * A production pod served traffic for 21 hours while `/health` said
 * `starting`: after a SIGUSR1 in-process restart the already-ready branch
 * repaired only the marker file, and only when it was missing, and the JSON
 * that `/health` actually reads was never rewritten; nothing bounded a load
 * that did not finish; and neither the marker clear nor the repair logged.
 * Each of those is pinned here against a redirected pair of files, because
 * the real `/tmp/gateway-ready*` are a contract with the health probe and a
 * test must not clobber them (`gateway-warmup.contract.test.ts`).
 */

const catalog = vi.hoisted(() => ({
  // One deferred per load so the test decides when the catalogue "finishes".
  pending: [] as Array<{ resolve: () => void; reject: (err: Error) => void }>,
  load: vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        catalog.pending.push({ resolve, reject });
      }),
  ),
}));

vi.mock("../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: catalog.load,
  resetModelCatalogCache: vi.fn(),
}));

// What the boot-step wait answers when a case does not set it: nothing open.
const NO_STEPS_OPEN = { openAtStart: [] as string[], stillOpen: [] as string[], waitedMs: 0, capped: false };

const bootSteps = vi.hoisted(() => ({
  wait: vi.fn(),
}));

// The boot profiler writes a report file on the ready transition; none of
// that is under test and it must not land on the machine running this. The
// boot-step wait is its own pin (`boot-profiler.test.ts`); here it is a seam
// the cases below drive.
vi.mock("../infra/boot-profiler.js", () => ({
  bootEmitNow: vi.fn(),
  bootRecord: vi.fn(),
  waitForBootStepsToClose: bootSteps.wait,
}));

const {
  GATEWAY_WARMUP_WATCHDOG_MS,
  ensureGatewayWarmup,
  getGatewayWarmupState,
  persistGatewayWarmupState,
  repairGatewayReadinessFiles,
  setGatewayReadinessPathsForTests,
} = await import("./gateway-warmup.js");

type Logger = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
type Api = GatewayWarmupHost & { logger: Logger };

function gatewayApi(): Api {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { process: { isGateway: true } },
  } as unknown as Api;
}

function lines(logger: Logger, level: "info" | "warn"): string[] {
  return logger[level].mock.calls.map((call) => String(call[0]));
}

let dir: string;
let markerPath: string;
let statusPath: string;
const saved = new Map<string, unknown>();

function readStatus(): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(statusPath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The catalogue is reached through a dynamic import inside the warm-up, so
 * the deferred exists only after that import has resolved: wait for it.
 */
async function loadStarted(): Promise<{ resolve: () => void; reject: (err: Error) => void }> {
  for (let i = 0; i < 50 && catalog.pending.length === 0; i += 1) {
    await Promise.resolve();
  }
  if (catalog.pending.length === 0) {
    throw new Error("the model catalogue load never started");
  }
  return catalog.pending[0];
}

async function settle(): Promise<void> {
  // Let the load's continuation and the ready write run.
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "warmup-readiness-"));
  markerPath = path.join(dir, "gateway-ready");
  statusPath = path.join(dir, "gateway-ready.json");
  setGatewayReadinessPathsForTests({ markerPath, statusPath });
  const g = globalThis as Record<string, unknown>;
  for (const key of ["__gatewayWarmupState", "__gatewayReady", "__gatewayWarmupPromise"]) {
    saved.set(key, g[key]);
    delete g[key];
  }
  catalog.pending.length = 0;
  catalog.load.mockClear();
  bootSteps.wait.mockReset();
  bootSteps.wait.mockResolvedValue(NO_STEPS_OPEN);
});

afterEach(() => {
  setGatewayReadinessPathsForTests(null);
  const g = globalThis as Record<string, unknown>;
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete g[key];
    } else {
      g[key] = value;
    }
  }
  saved.clear();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a cold boot (unchanged semantics)", () => {
  it("writes starting with no marker, then ready with the marker, and logs the marker write", async () => {
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);

    expect(readStatus()?.status).toBe("starting");
    expect(fs.existsSync(markerPath)).toBe(false);
    expect((globalThis as Record<string, unknown>).__gatewayReady).toBe(false);

    (await loadStarted()).resolve();
    await done;

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect((globalThis as Record<string, unknown>).__gatewayReady).toBe(true);
    expect(lines(api.logger, "info").some((l) => l.includes(`readiness marker written to ${markerPath}`))).toBe(true);
  });
});

describe("readiness waits for the boot steps (#878)", () => {
  // ai.host.example.com at 0.3.258 wrote the marker when the catalogue loaded, 27 s
  // before its boot steps finished; Kubernetes routed on it, and both
  // WebSocket connects in that window timed out at 10 s with the loop blocked
  // for 200 to 1700 ms at a time.
  type Wait = typeof NO_STEPS_OPEN;

  it("holds the marker and the JSON while boot steps are open, and writes both once they close", async () => {
    let finish: (wait: Wait) => void = () => {};
    bootSteps.wait.mockImplementationOnce(() => new Promise<Wait>((resolve) => (finish = resolve)));
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await settle();

    // The catalogue is loaded and the in-process flag has flipped, so the
    // deferred sweeps that wait on it are released as before. The files the
    // probe reads still say starting.
    expect(bootSteps.wait).toHaveBeenCalledTimes(1);
    expect((globalThis as Record<string, unknown>).__gatewayReady).toBe(true);
    expect(readStatus()?.status).toBe("starting");
    expect(fs.existsSync(markerPath)).toBe(false);

    finish({
      openAtStart: ["skills:prune", "agent-profile-hydration"],
      stillOpen: [],
      waitedMs: 16_500,
      capped: false,
    });
    await done;

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    const info = lines(api.logger, "info");
    const held = info.findIndex((l) =>
      l.includes(
        "readiness held 16500ms until the boot steps closed (open at catalogue load: skills:prune, agent-profile-hydration)",
      ),
    );
    const written = info.findIndex((l) => l.includes(`readiness marker written to ${markerPath}`));
    expect(held).toBeGreaterThanOrEqual(0);
    expect(written).toBeGreaterThan(held);
  });

  it("writes ready at the cap and names the steps still open", async () => {
    bootSteps.wait.mockResolvedValueOnce({
      openAtStart: ["skills-sync", "model-routing-check"],
      stillOpen: ["skills-sync"],
      waitedMs: 60_000,
      capped: true,
    });
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(
      lines(api.logger, "warn").some((l) =>
        l.includes("boot steps still open after 60s (skills-sync); writing the readiness marker anyway"),
      ),
    ).toBe(true);
  });

  it("writes ready when the wait itself fails, and says so", async () => {
    bootSteps.wait.mockRejectedValueOnce(new Error("profiler state unreadable"));
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(
      lines(api.logger, "warn").some(
        (l) => l.includes("boot step wait failed") && l.includes("profiler state unreadable"),
      ),
    ).toBe(true);
  });

  it("adds no line when no boot step was open", async () => {
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;

    expect(readStatus()?.status).toBe("ready");
    expect(lines(api.logger, "info").some((l) => l.includes("readiness held"))).toBe(false);
    expect(lines(api.logger, "warn")).toEqual([]);
  });
});

describe("the already-ready branch (an in-process restart)", () => {
  async function bootToReady(api = gatewayApi()) {
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;
    return api;
  }

  it("rewrites the JSON /health reads, not only the marker, when the JSON was left at starting", async () => {
    await bootToReady();
    // What the incident looked like on disk: the marker present, the JSON
    // saying something other than ready. The old branch saw the marker and
    // did nothing; /health then adopted `starting` for the life of the process.
    fs.writeFileSync(statusPath, JSON.stringify({ status: "starting", startedAt: "2026-09-08T15:45:45.000Z" }));
    expect(fs.existsSync(markerPath)).toBe(true);

    const api = gatewayApi();
    await ensureGatewayWarmup(api);

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(catalog.load).toHaveBeenCalledTimes(1);
    expect(
      lines(api.logger, "info").some(
        (l) => l.includes("readiness files rewritten from in-process state") && l.includes("in-process restart"),
      ),
    ).toBe(true);
  });

  it("restores both files when both are gone", async () => {
    await bootToReady();
    fs.rmSync(statusPath);
    fs.rmSync(markerPath);

    await ensureGatewayWarmup(gatewayApi());

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
  });
});

describe("the watchdog bounds starting", () => {
  it("reports failed with a named log line when the load overruns, then ready once it finishes", async () => {
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    expect(readStatus()?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(GATEWAY_WARMUP_WATCHDOG_MS - 1);
    expect(readStatus()?.status).toBe("starting");

    await vi.advanceTimersByTimeAsync(1);
    await done;

    const status = readStatus();
    expect(status?.status).toBe("failed");
    expect(String(status?.error)).toContain("watchdog");
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(lines(api.logger, "warn").some((l) => l.includes("model catalog load has not completed after 300s"))).toBe(
      true,
    );
    // The load is not abandoned: a late completion still becomes ready.
    (await loadStarted()).resolve();
    await settle();

    expect(readStatus()?.status).toBe("ready");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(getGatewayWarmupState().status).toBe("ready");
    expect(lines(api.logger, "info").some((l) => l.includes("after the watchdog had fired"))).toBe(true);
  });

  it("does not fire once the load has finished in time", async () => {
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;
    await vi.advanceTimersByTimeAsync(GATEWAY_WARMUP_WATCHDOG_MS + 1);

    expect(readStatus()?.status).toBe("ready");
    expect(lines(api.logger, "warn")).toEqual([]);
  });

  it("records the load's own failure when that is what arrives after the watchdog", async () => {
    const api = gatewayApi();
    const done = ensureGatewayWarmup(api);
    await vi.advanceTimersByTimeAsync(GATEWAY_WARMUP_WATCHDOG_MS);
    await done;
    expect(readStatus()?.status).toBe("failed");

    (await loadStarted()).reject(new Error("catalogue chunk missing"));
    await settle();

    const status = readStatus();
    expect(status?.status).toBe("failed");
    expect(String(status?.error)).toContain("catalogue chunk missing");
    expect(lines(api.logger, "warn").some((l) => l.includes("failed after the watchdog had fired"))).toBe(true);
  });
});

describe("the marker clear and the repair are logged", () => {
  it("says so when a non-ready state removes the marker", () => {
    const api = gatewayApi();
    persistGatewayWarmupState({ status: "ready", finishedAt: "2026-09-13T00:00:00.000Z" }, api);
    expect(fs.existsSync(markerPath)).toBe(true);

    persistGatewayWarmupState({ status: "starting", startedAt: "2026-09-13T00:00:01.000Z" }, api);

    expect(fs.existsSync(markerPath)).toBe(false);
    expect(
      lines(api.logger, "info").some((l) => l.includes(`readiness marker ${markerPath} cleared (status=starting)`)),
    ).toBe(true);
  });

  it("repairGatewayReadinessFiles rewrites both files from a ready state and names the reason", () => {
    const api = gatewayApi();
    persistGatewayWarmupState({ status: "ready", finishedAt: "2026-09-13T00:00:00.000Z", elapsedMs: 6228 }, api);
    fs.rmSync(statusPath);
    fs.rmSync(markerPath);

    const logger = { info: vi.fn(), warn: vi.fn() };
    expect(repairGatewayReadinessFiles("/health found the file missing", logger)).toBe(true);

    expect(readStatus()).toMatchObject({ status: "ready", elapsedMs: 6228 });
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(lines(logger as Logger, "info").some((l) => l.includes("/health found the file missing"))).toBe(true);
  });

  it("repairGatewayReadinessFiles writes nothing while warm-up is not ready", () => {
    // Control: the same fixture is writable (the ready case above proves it),
    // so an absent file here is the guard, not a broken fixture.
    const api = gatewayApi();
    persistGatewayWarmupState({ status: "starting", startedAt: "2026-09-13T00:00:00.000Z" }, api);
    fs.rmSync(statusPath);

    expect(repairGatewayReadinessFiles("probe", { info: vi.fn(), warn: vi.fn() })).toBe(false);
    expect(fs.existsSync(statusPath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it("warns when a readiness file cannot be written instead of staying silent", () => {
    const api = gatewayApi();
    // A directory where the file should be: the write fails with EISDIR.
    fs.mkdirSync(statusPath);

    persistGatewayWarmupState({ status: "ready", finishedAt: "2026-09-13T00:00:00.000Z" }, api);

    expect(lines(api.logger, "warn").some((l) => l.includes(`could not write ${statusPath}`))).toBe(true);
  });
});

describe("the readiness pair is replaced, never written in place", () => {
  // The 0.3.230 roll: a cold boot wrote the pair and 1.2 s later /health
  // rewrote it "from in-process state" on every tenant. `writeFileSync` on the
  // JSON truncates first and fills afterwards, so any reader between the two
  // sees an empty or partial document; the document is now written beside its
  // path and renamed over it, and the marker follows the same way, after it.
  async function bootToReady(api = gatewayApi()) {
    const done = ensureGatewayWarmup(api);
    (await loadStarted()).resolve();
    await done;
    return api;
  }

  it("a write that dies half way leaves the previous document intact", async () => {
    await bootToReady();
    const before = readStatus();
    expect(before?.status).toBe("ready");

    // Whatever file the JSON is written to -- the path itself before the fix,
    // its temp sibling after it -- gets twelve bytes and then ENOSPC.
    const realWrite = fs.writeFileSync;
    const dying = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, ...rest) => {
      if (String(file).startsWith(statusPath)) {
        realWrite.call(fs, file, typeof data === "string" ? data.slice(0, 12) : data, ...(rest as []));
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return realWrite.call(fs, file, data, ...(rest as []));
    });
    const logger = { info: vi.fn(), warn: vi.fn() };
    try {
      expect(repairGatewayReadinessFiles("probe", logger)).toBe(true);
    } finally {
      dying.mockRestore();
    }

    expect(readStatus()).toEqual(before);
    expect(lines(logger as Logger, "warn").some((l) => l.includes(`could not write ${statusPath}`))).toBe(true);
    // The temp sibling does not linger either.
    expect(fs.readdirSync(dir).toSorted()).toEqual(["gateway-ready", "gateway-ready.json"]);
  });

  it("the JSON reaches its path by rename and the marker follows it, with nothing left beside them", async () => {
    const renamedTo: string[] = [];
    const realRename = fs.renameSync;
    const watching = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renamedTo.push(String(to));
      return realRename.call(fs, from, to);
    });
    try {
      await bootToReady();
    } finally {
      watching.mockRestore();
    }

    // `starting` renames the JSON alone (no marker while starting); `ready`
    // renames the JSON and then the marker, in that order.
    expect(renamedTo).toEqual([statusPath, statusPath, markerPath]);
    expect(readStatus()?.status).toBe("ready");
    expect(fs.readFileSync(markerPath, "utf8")).toBe(readStatus()?.finishedAt);
    expect(fs.readdirSync(dir).toSorted()).toEqual(["gateway-ready", "gateway-ready.json"]);
  });
});
