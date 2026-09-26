/**
 * What the config write lock's log lines say (#879). On the 0.3.259 boot the
 * refusal named one holder of seven seconds for a fifteen-second wait, and the
 * dead-candidate line named only a hash. Every line now says whose: the
 * refusal lists every writer that held the lock during the wait and the time
 * no writer covers, and the sweep names each candidate's owner and process.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
}));

vi.mock("../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: (message: string) => hoisted.lines.push({ level: "info", message }),
    warn: (message: string) => hoisted.lines.push({ level: "warn", message }),
    error: (message: string) => hoisted.lines.push({ level: "error", message }),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

import { resetFileLockStateForTest, resolveFileLockPath } from "../plugin-sdk/file-lock.js";
import { sweepDeadConfigLockCandidates, withConfigWriteLease } from "./write-transaction.js";

let dir: string;
let configPath: string;

beforeEach(() => {
  hoisted.lines.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-lock-lines-"));
  configPath = path.join(dir, "openclaw.json");
  fs.writeFileSync(configPath, "{}\n");
});

afterEach(async () => {
  await resetFileLockStateForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("the config write lock's lines", () => {
  it("names every writer that held the lock while a refused waiter waited, and the time none did", async () => {
    const firstEntered = gate();
    const firstDone = gate();
    const secondEntered = gate();
    const secondDone = gate();
    const first = withConfigWriteLease({ configPath, label: "cleanup-legacy-model-keys" }, async () => {
      firstEntered.open();
      await firstDone.opened;
    });
    await firstEntered.opened;
    const second = withConfigWriteLease({ configPath, label: "model-routing-check" }, async () => {
      secondEntered.open();
      await secondDone.opened;
    });
    const waiter = withConfigWriteLease(
      { configPath, label: "dev-fake-provider-reconcile", timeoutMs: 400 },
      async () => undefined,
    ).catch((error: unknown) => error);

    await new Promise((resolve) => setTimeout(resolve, 100));
    firstDone.open();
    await first;
    await secondEntered.opened;
    const refusal = await waiter;
    secondDone.open();
    await second;

    const message = (refusal as Error).message;
    expect(message).toMatch(/held by model-routing-check for \d+ ms/u);
    expect(message).toMatch(
      /holders during the wait: cleanup-legacy-model-keys \d+ ms, model-routing-check \d+ ms; not held by any writer: \d+ ms/u,
    );
    const warn = hoisted.lines.find((line) => line.level === "warn" && line.message.includes("gave up after"));
    expect(warn?.message).toMatch(/^dev-fake-provider-reconcile gave up after \d+ ms waiting/u);
    expect(warn?.message).toContain("holders during the wait: cleanup-legacy-model-keys");
  });

  it("names the owner and its process on every candidate line", async () => {
    const lockPath = resolveFileLockPath(fs.realpathSync(configPath));
    const candidate = `${lockPath}.candidate-1171edcb`;
    fs.writeFileSync(
      candidate,
      JSON.stringify({
        version: 2,
        generation: "gen-dead",
        hostname: "tenant-1a2b3c4e-978d66b46-kfw4z",
        pid: 142,
        processStartTime: null,
        createdAt: Date.now() - 24 * 60 * 60 * 1000,
      }),
    );
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    fs.utimesSync(candidate, old, old);

    await sweepDeadConfigLockCandidates(configPath);

    expect(fs.existsSync(candidate)).toBe(false);
    expect(hoisted.lines).toContainEqual({
      level: "info",
      message:
        "removed a dead owner's config lock candidate: openclaw.json.write-lock.candidate-1171edcb (owner tenant-1a2b3c4e-978d66b46-kfw4z, pid 142)",
    });
  });
});
