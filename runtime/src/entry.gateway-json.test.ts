/**
 * `gateway call … --json` output is parsed by scripts (deploy/smoke-check.sh
 * reads `gateway call models.list --json`): the entry's thread-pool sizing for
 * `gateway` commands must print nothing of its own, on stdout or stderr.
 */
import process from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runCliMock = vi.hoisted(() =>
  vi.fn(async () => {
    console.log(JSON.stringify({ models: [{ id: "m", connected: true }] }));
  }),
);

vi.mock("./cli/run-main.js", () => ({ runCli: runCliMock }));
vi.mock("./cli/respawn-policy.js", () => ({ shouldSkipRespawnForArgv: () => true }));
vi.mock("./infra/is-main.js", () => ({ isMainModule: () => true }));
vi.mock("./infra/warning-filter.js", () => ({ installProcessWarningFilter: () => {} }));
vi.mock("./process/child-process-bridge.js", () => ({ attachChildProcessBridge: () => {} }));

describe("entry for `gateway call … --json`", () => {
  let originalArgv: string[];
  let originalPoolSize: string | undefined;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    originalArgv = [...process.argv];
    originalPoolSize = process.env.UV_THREADPOOL_SIZE;
    // Unset, so the entry sizes the pool as it would on a plain install.
    delete process.env.UV_THREADPOOL_SIZE;
    process.argv = ["node", "1p", "gateway", "call", "models.list", "--json"];
  });

  afterEach(async () => {
    process.argv = originalArgv;
    (await import("./bootstrap/gateway-thread-pool.js")).resetGatewayThreadPoolRecordForTests();
    if (originalPoolSize === undefined) {
      delete process.env.UV_THREADPOOL_SIZE;
    } else {
      process.env.UV_THREADPOOL_SIZE = originalPoolSize;
    }
    vi.restoreAllMocks();
  });

  it("prints only the command's JSON: stdout parses, and nothing goes to stderr", async () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
    vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));

    await import("./entry.js");
    await vi.waitFor(() => expect(runCliMock).toHaveBeenCalledTimes(1));

    expect(() => JSON.parse(out.join("\n"))).not.toThrow();
    expect(JSON.parse(out.join("\n"))).toEqual({ models: [{ id: "m", connected: true }] });
    expect(err).toEqual([]);
    // The pool was sized all the same, and the variable did not stay behind.
    const { recordedGatewayThreadPoolSize } = await import("./bootstrap/gateway-thread-pool.js");
    expect(recordedGatewayThreadPoolSize()).toBe(8);
    expect(process.env.UV_THREADPOOL_SIZE).toBeUndefined();
  });
});
