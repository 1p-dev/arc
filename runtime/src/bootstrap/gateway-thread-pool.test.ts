import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countLibuvWorkerThreads,
  GATEWAY_THREAD_POOL_SIZE,
  logGatewayThreadPool,
  logRecordedGatewayThreadPool,
  recordedGatewayThreadPoolSize,
  resetGatewayThreadPoolRecordForTests,
  sizeGatewayThreadPool,
} from "./gateway-thread-pool.js";

afterEach(() => {
  resetGatewayThreadPoolRecordForTests();
});

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("sizeGatewayThreadPool", () => {
  it("sets the size only while the pool starts, then removes it so children inherit nothing", async () => {
    const env: NodeJS.ProcessEnv = {};
    let seenWhileStarting: string | undefined;
    const startPool = vi.fn(async () => {
      seenWhileStarting = env.UV_THREADPOOL_SIZE;
    });

    const result = await sizeGatewayThreadPool({ command: "gateway", env, startPool });

    expect(result).toEqual({ applied: true, size: GATEWAY_THREAD_POOL_SIZE });
    expect(startPool).toHaveBeenCalledTimes(1);
    expect(seenWhileStarting).toBe(String(GATEWAY_THREAD_POOL_SIZE));
    expect("UV_THREADPOOL_SIZE" in env).toBe(false);
  });

  it("leaves an operator's own value alone and does not start the pool", async () => {
    const env: NodeJS.ProcessEnv = { UV_THREADPOOL_SIZE: "4" };
    const startPool = vi.fn(async () => {});

    const result = await sizeGatewayThreadPool({ command: "gateway", env, startPool });

    expect(result).toEqual({ applied: false, reason: "operator-set" });
    expect(startPool).not.toHaveBeenCalled();
    expect(env.UV_THREADPOOL_SIZE).toBe("4");
  });

  it("does nothing for other commands", async () => {
    const env: NodeJS.ProcessEnv = {};
    const startPool = vi.fn(async () => {});

    const result = await sizeGatewayThreadPool({ command: "status", env, startPool });

    expect(result).toEqual({ applied: false, reason: "not-gateway" });
    expect(startPool).not.toHaveBeenCalled();
    expect("UV_THREADPOOL_SIZE" in env).toBe(false);
  });

  it("removes the variable even when the starting call fails", async () => {
    const env: NodeJS.ProcessEnv = {};
    const result = await sizeGatewayThreadPool({
      command: "gateway",
      env,
      startPool: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(result.applied).toBe(true);
    expect("UV_THREADPOOL_SIZE" in env).toBe(false);
  });
});

// A real process: libuv reads the size once, when the pool first takes work,
// so only a fresh process can show the size took effect and that its own
// child sees no variable. Linux only (thread names come from /proc).
describe.runIf(process.platform === "linux")("in a real process", () => {
  function probe(env: NodeJS.ProcessEnv): { workers: number | null; childSees: string | null } {
    const code = `
      import { spawnSync } from "node:child_process";
      import fs from "node:fs";
      import { countLibuvWorkerThreads, sizeGatewayThreadPool } from "./src/bootstrap/gateway-thread-pool.ts";
      await sizeGatewayThreadPool({ command: "gateway" });
      // Pool work of its own, so the pool runs even where the sizing stood aside.
      await Promise.all(Array.from({ length: 16 }, () => fs.promises.stat(".")));
      const child = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.UV_THREADPOOL_SIZE ?? 'unset')"], { encoding: "utf8" });
      console.log("PROBE_JSON=" + JSON.stringify({ workers: countLibuvWorkerThreads(), childSees: child.stdout }));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--experimental-strip-types", "-e", code], {
      cwd: RUNTIME_ROOT,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const marker = result.stdout.split(/\r?\n/u).find((line) => line.startsWith("PROBE_JSON="));
    expect(marker, result.stdout).toBeDefined();
    return JSON.parse(marker!.slice("PROBE_JSON=".length));
  }

  const baseEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    delete env.UV_THREADPOOL_SIZE;
    delete env.NODE_OPTIONS;
    return env;
  };

  it("runs the gateway's pool at the set size, and its children inherit no setting", () => {
    expect(probe(baseEnv())).toEqual({ workers: GATEWAY_THREAD_POOL_SIZE, childSees: "unset" });
  });

  it("an operator's own value wins, and children keep it", () => {
    expect(probe({ ...baseEnv(), UV_THREADPOOL_SIZE: "3" })).toEqual({ workers: 3, childSees: "3" });
  });
});

describe("countLibuvWorkerThreads", () => {
  it("answers null where the task directory cannot be read", () => {
    expect(countLibuvWorkerThreads("/nonexistent/task")).toBeNull();
  });
});

describe("logGatewayThreadPool", () => {
  const capture = () => {
    const lines: Array<[string, string]> = [];
    return {
      lines,
      log: { info: (line: string) => lines.push(["info", line]), warn: (line: string) => lines.push(["warn", line]) },
    };
  };

  it("says the running count at info when it matches", () => {
    const { lines, log } = capture();
    logGatewayThreadPool(8, 8, log);
    expect(lines).toEqual([["info", "file thread pool: 8 workers (asked for 8)"]]);
  });

  it("warns when the running count differs from the size asked for", () => {
    const { lines, log } = capture();
    logGatewayThreadPool(8, 4, log);
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe("warn");
    expect(lines[0][1]).toContain("4 workers running, but 8 were asked for");
  });

  it("says the count is unknown where it cannot be read", () => {
    const { lines, log } = capture();
    logGatewayThreadPool(8, null, log);
    expect(lines).toEqual([
      ["info", "file thread pool: asked for 8 workers; the running count is unknown on this platform"],
    ]);
  });
});

describe("the recorded size for the gateway server's startup log", () => {
  it("is recorded only when the entry sized the pool", async () => {
    await sizeGatewayThreadPool({ command: "gateway", env: { UV_THREADPOOL_SIZE: "4" }, startPool: async () => {} });
    expect(recordedGatewayThreadPoolSize()).toBeNull();
    await sizeGatewayThreadPool({ command: "status", env: {}, startPool: async () => {} });
    expect(recordedGatewayThreadPoolSize()).toBeNull();
    await sizeGatewayThreadPool({ command: "gateway", env: {}, startPool: async () => {} });
    expect(recordedGatewayThreadPoolSize()).toBe(GATEWAY_THREAD_POOL_SIZE);
  });

  it("logs nothing when nothing was recorded, and the line through the given logger when it was", () => {
    const info = vi.fn();
    const warn = vi.fn();
    logRecordedGatewayThreadPool({ info, warn }, null, 8);
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    logRecordedGatewayThreadPool({ info, warn }, 8, 8);
    expect(info).toHaveBeenCalledWith("file thread pool: 8 workers (asked for 8)");
  });
});
