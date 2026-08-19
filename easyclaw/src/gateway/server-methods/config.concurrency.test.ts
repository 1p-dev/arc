import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

type StoredConfig = Record<string, unknown>;

const snapshotForWriteGate = vi.hoisted(() => vi.fn());
const centralWriterFault = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: async () => {
      const result = await actual.readConfigFileSnapshotForWrite();
      await snapshotForWriteGate();
      return result;
    },
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      if (centralWriterFault.current !== undefined) {
        throw centralWriterFault.current;
      }
      return await actual.writeConfigFile(...args);
    },
  };
});

vi.mock("../../agents/agent-scope.js", () => ({
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));

vi.mock("../../agents/reserved-agent-policy.js", () => ({
  changesReservedEngramAgent: () => false,
}));

vi.mock("../../channels/plugins/index.js", () => ({
  listChannelPlugins: () => [],
}));

vi.mock("../../plugins/loader.js", () => ({
  loadOpenClawPlugins: () => ({ plugins: [] }),
}));

import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  ConfigWriteConflictError,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { configHandlers } from "./config.js";

type CapturedResponse = {
  ok: boolean;
  payload?: unknown;
  error?: { code?: string; message?: string };
};

type ConfigWriteMethod = "config.set" | "config.patch" | "config.apply";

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
        throw new Error(`Unexpected config snapshot-for-write read ${readIndex + 1}`);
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

function describeFailure(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  return String(value);
}

function isExplicitConflict(value: unknown): boolean {
  return /configwriteconflict|conflict|changed|stale|baseline|retry/iu.test(describeFailure(value));
}

async function callConfigWriteMethod(
  method: ConfigWriteMethod,
  rawConfig: StoredConfig,
  baseHash: string,
): Promise<{
  response: CapturedResponse;
  context: {
    broadcast: ReturnType<typeof vi.fn>;
  };
}> {
  const handler = configHandlers[method];
  if (!handler) {
    throw new Error(`${method} handler is unavailable`);
  }
  let captured: CapturedResponse | undefined;
  const context = {
    broadcast: vi.fn(),
    logGateway: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
  await handler({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: {
      raw: JSON.stringify(rawConfig),
      baseHash,
      acknowledged_skills_loaded: true,
    },
    client: null,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      captured = { ok, payload, error };
    },
    context: context as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return { response: captured, context };
}

async function callConfigSet(rawConfig: StoredConfig, baseHash: string): Promise<CapturedResponse> {
  return (await callConfigWriteMethod("config.set", rawConfig, baseHash)).response;
}

async function settle<T>(operation: Promise<T>): Promise<PromiseSettledResult<T>> {
  try {
    return { status: "fulfilled", value: await operation };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

async function runAtSameBaseHash(
  baseHash: string,
): Promise<[PromiseSettledResult<CapturedResponse>, PromiseSettledResult<CapturedResponse>]> {
  const interleaving = createOrderedReadInterleaving();
  snapshotForWriteGate.mockImplementation(interleaving.pauseNextRead);

  const firstResult = settle(callConfigSet({ logging: { level: "debug" } }, baseHash));
  await interleaving.waitUntilCaptured(0);
  const secondResult = settle(callConfigSet({ gateway: { port: 18790 } }, baseHash));
  await interleaving.waitUntilCaptured(1);

  interleaving.release(0);
  const settledFirst = await firstResult;
  interleaving.release(1);
  const settledSecond = await secondResult;
  return [settledFirst, settledSecond];
}

async function withTempConfig(run: (configPath: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gateway-cas-"));
  const configPath = path.join(root, "openclaw.json");
  await fs.writeFile(configPath, "{}\n", "utf-8");
  try {
    await withEnvAsync(
      {
        OPENCLAW_AGENT_FILES: "0",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_DISABLE_CONFIG_CACHE: "1",
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_TEST_FAST: "1",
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

describe("gateway config write concurrency", () => {
  beforeEach(() => {
    snapshotForWriteGate.mockReset();
    centralWriterFault.current = undefined;
  });

  it("rejects one of two overlapping writes that present the same baseHash", async () => {
    await withTempConfig(async (configPath) => {
      const initialSnapshot = await readConfigFileSnapshot();
      const baseHash = resolveConfigSnapshotHash(initialSnapshot);
      if (!baseHash) {
        throw new Error("Initial config snapshot did not have a hash");
      }

      const outcomes = await runAtSameBaseHash(baseHash);
      const responses = outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? [outcome.value] : [],
      );
      const rejected = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      const responseConflicts = responses.filter(
        (response) => !response.ok && isExplicitConflict(response.error?.message),
      );
      const rejectedConflicts = rejected.filter(isExplicitConflict);
      const persisted = JSON.parse(await fs.readFile(configPath, "utf-8")) as {
        logging?: { level?: string };
        gateway?: { port?: number };
      };
      const missingSuccessfulEffects = [
        ...(outcomes[0].status === "fulfilled" &&
        outcomes[0].value.ok &&
        persisted.logging?.level !== "debug"
          ? ["logging.level"]
          : []),
        ...(outcomes[1].status === "fulfilled" &&
        outcomes[1].value.ok &&
        persisted.gateway?.port !== 18790
          ? ["gateway.port"]
          : []),
      ];

      expect({
        successCount: responses.filter((response) => response.ok).length,
        explicitConflictCount: responseConflicts.length + rejectedConflicts.length,
        unexpectedFailureCount:
          responses.filter((response) => !response.ok).length - responseConflicts.length,
        unexpectedRejectionCount: rejected.length - rejectedConflicts.length,
        missingSuccessfulEffects,
      }).toEqual({
        successCount: 1,
        explicitConflictCount: 1,
        unexpectedFailureCount: 0,
        unexpectedRejectionCount: 0,
        missingSuccessfulEffects: [],
      });
    });
  });

  it.each<ConfigWriteMethod>(["config.set", "config.patch", "config.apply"])(
    "%s maps a commit-time conflict to the existing actionable stale-config response",
    async (method) => {
      await withTempConfig(async () => {
        const initialSnapshot = await readConfigFileSnapshot();
        const baseHash = resolveConfigSnapshotHash(initialSnapshot);
        if (!baseHash) {
          throw new Error("Initial config snapshot did not have a hash");
        }
        centralWriterFault.current = new ConfigWriteConflictError();

        const { response, context } = await callConfigWriteMethod(
          method,
          { logging: { level: "debug" } },
          baseHash,
        );

        expect(response).toEqual({
          ok: false,
          payload: undefined,
          error: expect.objectContaining({
            code: "INVALID_REQUEST",
            message: expect.stringMatching(/config.*changed|conflict/iu),
          }),
        });
        expect(response.error?.message).toMatch(/re-run config\.get|reload|retry/iu);
        expect(context.broadcast).not.toHaveBeenCalled();
      });
    },
  );
});
