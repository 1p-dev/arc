import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createConfigIO } from "./io.js";
import type { OpenClawConfig } from "./types.js";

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

function createBarrier(parties: number) {
  const opened = createDeferred();
  let arrivals = 0;
  return async () => {
    arrivals += 1;
    if (arrivals === parties) {
      opened.resolve();
    }
    await opened.promise;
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

function describeFailure(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  return String(value);
}

function isExplicitConflict(value: unknown): boolean {
  return /configwriteconflict|conflict|changed|stale|baseline|retry/iu.test(describeFailure(value));
}

describe("config io write concurrency", () => {
  it("rejects a stale candidate instead of losing a successful independent write", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-config-cas-"));
    const configPath = path.join(root, "openclaw.json");
    await fs.writeFile(configPath, "{}\n", "utf-8");
    try {
      const io = createConfigIO({
        configPath,
        env: {
          ...process.env,
          OPENCLAW_AGENT_FILES: "0",
          OPENCLAW_STATE_DIR: root,
          OPENCLAW_TEST_FAST: "1",
        },
        logger: { warn: () => {}, error: () => {} },
      });
      const sharedReadBarrier = createBarrier(2);
      const readAtSharedBaseline = async () => {
        const result = await io.readConfigFileSnapshotForWrite();
        await sharedReadBarrier();
        return result;
      };
      const [firstRead, secondRead] = await Promise.all([
        readAtSharedBaseline(),
        readAtSharedBaseline(),
      ]);

      const firstCandidate: OpenClawConfig = {
        ...firstRead.snapshot.config,
        logging: { level: "debug" },
      };
      const secondCandidate: OpenClawConfig = {
        ...secondRead.snapshot.config,
        gateway: { port: 18790 },
      };
      const outcomes = [
        await settle(io.writeConfigFile(firstCandidate, firstRead.writeOptions)),
        await settle(io.writeConfigFile(secondCandidate, secondRead.writeOptions)),
      ];
      const rejected = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      const explicitConflicts = rejected.filter(isExplicitConflict);
      const persisted = JSON.parse(await fs.readFile(configPath, "utf-8")) as {
        logging?: { level?: string };
        gateway?: { port?: number };
      };
      const missingSuccessfulEffects = [
        ...(outcomes[0].status === "fulfilled" && persisted.logging?.level !== "debug"
          ? ["logging.level"]
          : []),
        ...(outcomes[1].status === "fulfilled" && persisted.gateway?.port !== 18790
          ? ["gateway.port"]
          : []),
      ];

      expect({
        successCount: outcomes.filter((outcome) => outcome.status === "fulfilled").length,
        explicitConflictCount: explicitConflicts.length,
        unexpectedRejectionCount: rejected.length - explicitConflicts.length,
        missingSuccessfulEffects,
      }).toEqual({
        successCount: 1,
        explicitConflictCount: 1,
        unexpectedRejectionCount: 0,
        missingSuccessfulEffects: [],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
