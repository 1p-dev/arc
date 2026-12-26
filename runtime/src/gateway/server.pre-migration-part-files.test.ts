/**
 * A gateway's boot starts the job that removes an unfinished database copy
 * (`player-one-db/pre-migration-part-files.ts`), with no copy due, and its close
 * stops it. The real boot and the real job; only the wait between its two looks
 * is shortened. Which files go and which stay is
 * `player-one-db/pre-migration-part-files.test.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { PRE_MIGRATION_COPY_DIRNAME, preMigrationCopyName } from "../player-one-db/pre-migration-copy.js";
import { getFreePort, installGatewayTestHooks, startGatewayServer } from "./test-helpers.js";

const { signals } = vi.hoisted(() => ({ signals: [] as AbortSignal[] }));

vi.mock("../player-one-db/pre-migration-part-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../player-one-db/pre-migration-part-files.js")>();
  return {
    ...actual,
    removeLeftoverPartFiles: (signal: AbortSignal) => {
      signals.push(signal);
      return actual.removeLeftoverPartFiles(signal, 200);
    },
  };
});

// Full boot: the minimal one starts no background jobs of this kind.
installGatewayTestHooks({ minimalGateway: false });

it(
  "a gateway start removes a leftover part file, keeps the finished copy beside it, and close stops the job",
  async () => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("the gateway harness set no state directory");
    }
    const backupsDir = path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
    const part = path.join(backupsDir, "1p.db.pre-migration.partial");
    const finished = path.join(backupsDir, preMigrationCopyName("1p.db", 60, new Date(0)));
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(part, "half");
    fs.writeFileSync(finished, "whole");

    const server = await startGatewayServer(await getFreePort());
    try {
      await vi.waitFor(() => expect(fs.existsSync(part)).toBe(false), { timeout: scaleTestTimeout(10_000) });
      expect(fs.readFileSync(finished, "utf8")).toBe("whole");
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(false);
    } finally {
      await server.close();
    }
    expect(signals[0].aborted).toBe(true);
  },
  scaleTestTimeout(120_000),
);
