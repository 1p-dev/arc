import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const snapshotGate = vi.hoisted(() => vi.fn());

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshot: async () => {
      const snapshot = await actual.readConfigFileSnapshot();
      await snapshotGate();
      return snapshot;
    },
  };
});

import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import * as io from "../config/io.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { agentsBindCommand, agentsUnbindCommand } from "./agents.js";

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createOrderedReadInterleaving() {
  const captured = [createDeferred(), createDeferred()];
  const released = [createDeferred(), createDeferred()];
  let nextRead = 0;

  return {
    pauseNextRead: async () => {
      const readIndex = nextRead++;
      const capture = captured[readIndex];
      const release = released[readIndex];
      if (!capture || !release) {
        throw new Error(`Unexpected config snapshot read ${readIndex + 1}`);
      }
      capture.resolve();
      await release.promise;
    },
    waitUntilCaptured: async (readIndex: number) => {
      const capture = captured[readIndex];
      if (!capture) {
        throw new Error(`Missing capture slot ${readIndex}`);
      }
      await capture.promise;
    },
    release: (readIndex: number) => {
      const release = released[readIndex];
      if (!release) {
        throw new Error(`Missing release slot ${readIndex}`);
      }
      release.resolve();
    },
  };
}

async function settle(operation: Promise<void>): Promise<PromiseSettledResult<void>> {
  try {
    await operation;
    return { status: "fulfilled", value: undefined };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

async function runWithSharedReadBarrier(
  first: () => Promise<void>,
  second: () => Promise<void>,
): Promise<[PromiseSettledResult<void>, PromiseSettledResult<void>]> {
  const interleaving = createOrderedReadInterleaving();
  snapshotGate.mockImplementation(interleaving.pauseNextRead);

  const firstResult = settle(first());
  await interleaving.waitUntilCaptured(0);
  const secondResult = settle(second());
  await interleaving.waitUntilCaptured(1);

  interleaving.release(0);
  const settledFirst = await firstResult;
  interleaving.release(1);
  const settledSecond = await secondResult;
  return [settledFirst, settledSecond];
}

function describeFailure(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  return String(value);
}

function isExplicitConflict(value: unknown): boolean {
  return /configwriteconflict|conflict|changed|stale|baseline|retry/iu.test(describeFailure(value));
}

function expectOnlyExplicitConflicts(results: PromiseSettledResult<void>[]): void {
  expect(results.filter((result) => result.status === "fulfilled").length).toBeGreaterThan(0);
  for (const result of results) {
    if (result.status === "rejected") {
      expect(isExplicitConflict(result.reason), describeFailure(result.reason)).toBe(true);
    }
  }
}

function createRuntimeThatThrowsOnExit() {
  const runtime = createTestRuntime();
  runtime.exit.mockImplementation((code) => {
    const details = runtime.error.mock.calls.flat().map(String).join("\n");
    throw new Error(`CLI exit ${code}${details ? `: ${details}` : ""}`);
  });
  return runtime;
}

async function withTempConfig(
  initialConfig: PlayerOneConfig,
  run: (configPath: string) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bind-concurrency-"));
  const configPath = path.join(root, "1p.json");
  await fs.writeFile(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, "utf-8");
  try {
    await withEnvAsync(
      {
        PLAYER_ONE_AGENT_FILES: "0",
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        PLAYER_ONE_STATE_DIR: root,
        PLAYER_ONE_TEST_FAST: "1",
      },
      async () => {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
        try {
          await run(configPath);
        } finally {
          clearRuntimeConfigSnapshot();
          clearConfigCache();
          clearConfigSnapshotCache();
        }
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function readBindingChannels(configPath: string): Promise<string[]> {
  const config = JSON.parse(await fs.readFile(configPath, "utf-8")) as PlayerOneConfig;
  return (config.bindings ?? [])
    .map((binding) => ("match" in binding ? binding.match.channel : undefined))
    .filter((channel): channel is string => typeof channel === "string")
    .toSorted();
}

describe("agents binding command concurrency", () => {
  beforeEach(() => {
    snapshotGate.mockReset();
  });

  it("does not lose any binding whose concurrent add reports success", async () => {
    await withTempConfig({}, async (configPath) => {
      const results = await runWithSharedReadBarrier(
        () => agentsBindCommand({ bind: ["telegram:alpha"] }, createRuntimeThatThrowsOnExit()),
        () => agentsBindCommand({ bind: ["discord:beta"] }, createRuntimeThatThrowsOnExit()),
      );
      expectOnlyExplicitConflicts(results);
      const expectedChannels = results
        .flatMap((result, index) => (result.status === "fulfilled" ? [index === 0 ? "telegram" : "discord"] : []))
        .toSorted();

      expect(await readBindingChannels(configPath)).toEqual(expectedChannels);
    });
  });

  it("does not resurrect a binding whose concurrent removal reports success", async () => {
    await withTempConfig(
      {
        bindings: [
          {
            type: "route",
            agentId: "main",
            match: { channel: "slack", accountId: "remove-me" },
          },
        ],
      },
      async (configPath) => {
        const results = await runWithSharedReadBarrier(
          () => agentsUnbindCommand({ bind: ["slack:remove-me"] }, createRuntimeThatThrowsOnExit()),
          () => agentsBindCommand({ bind: ["telegram:add-me"] }, createRuntimeThatThrowsOnExit()),
        );
        expectOnlyExplicitConflicts(results);
        const expectedChannels = [
          ...(results[0].status === "fulfilled" ? [] : ["slack"]),
          ...(results[1].status === "fulfilled" ? ["telegram"] : []),
        ].toSorted();

        expect(await readBindingChannels(configPath)).toEqual(expectedChannels);
      },
    );
  });

  it("reports a stale bind conflict in plain mode without printing success", async () => {
    await withTempConfig({}, async (configPath) => {
      const staleRuntime = createTestRuntime();
      const realRead = io.readConfigFileSnapshotForWrite;
      let injected = false;
      vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
        const result = await realRead(...args);
        if (!injected) {
          injected = true;
          await fs.writeFile(
            configPath,
            `${JSON.stringify(
              {
                bindings: [{ type: "route", agentId: "main", match: { channel: "telegram", accountId: "alpha" } }],
              },
              null,
              2,
            )}\n`,
            "utf-8",
          );
        }
        return result;
      });
      try {
        await agentsBindCommand({ bind: ["discord:beta"] }, staleRuntime);
      } finally {
        vi.restoreAllMocks();
      }

      expect(staleRuntime.exit).toHaveBeenCalledWith(1);
      expect(staleRuntime.error).toHaveBeenCalledWith(expect.stringMatching(/config.*changed|conflict/iu));
      expect(staleRuntime.error).toHaveBeenCalledWith(expect.stringMatching(/reload|retry/iu));
      expect(staleRuntime.log).not.toHaveBeenCalledWith(expect.stringMatching(/updated|added bindings/iu));
      expect(await readBindingChannels(configPath)).toEqual(["telegram"]);
    });
  });

  it("reports a stale unbind conflict as JSON without printing a success payload", async () => {
    await withTempConfig(
      {
        bindings: [
          {
            type: "route",
            agentId: "main",
            match: { channel: "slack", accountId: "remove-me" },
          },
        ],
      },
      async (configPath) => {
        const staleRuntime = createTestRuntime();
        const realRead = io.readConfigFileSnapshotForWrite;
        let injected = false;
        vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
          const result = await realRead(...args);
          if (!injected) {
            injected = true;
            await fs.writeFile(
              configPath,
              `${JSON.stringify(
                {
                  bindings: [
                    { type: "route", agentId: "main", match: { channel: "slack", accountId: "remove-me" } },
                    { type: "route", agentId: "main", match: { channel: "telegram", accountId: "add-me" } },
                  ],
                },
                null,
                2,
              )}\n`,
              "utf-8",
            );
          }
          return result;
        });
        try {
          await agentsUnbindCommand({ bind: ["slack:remove-me"], json: true }, staleRuntime);
        } finally {
          vi.restoreAllMocks();
        }

        expect(staleRuntime.exit).toHaveBeenCalledWith(1);
        expect(staleRuntime.error).not.toHaveBeenCalled();
        expect(staleRuntime.log).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(String(staleRuntime.log.mock.calls[0]?.[0])) as {
          ok?: boolean;
          error?: string;
          hints?: string[];
          removed?: unknown[];
        };
        expect(payload).toEqual(
          expect.objectContaining({
            ok: false,
            error: expect.stringMatching(/config.*changed|conflict/iu),
            hints: expect.arrayContaining([expect.stringMatching(/reload|retry/iu)]),
          }),
        );
        expect(payload.removed).toBeUndefined();
        expect(await readBindingChannels(configPath)).toEqual(["slack", "telegram"]);
      },
    );
  });
});
