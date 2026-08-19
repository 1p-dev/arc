import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireAuthStoreTransactionLock } from "./auth-store-transaction-lock.js";

const quickOptions = {
  retries: {
    retries: 20,
    factor: 1,
    minTimeout: 10,
    maxTimeout: 10,
  },
} as const;

describe("auth store transaction lock", () => {
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
    }
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function createAuthPath(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-auth-lock-"));
    tempDirs.push(dir);
    const authPath = path.join(dir, "auth-profiles.json");
    await fs.writeFile(authPath, "{}\n", "utf8");
    return authPath;
  }

  it("serializes independent database connections without stale-file takeover", async () => {
    const authPath = await createAuthPath();
    const first = await acquireAuthStoreTransactionLock(authPath, quickOptions);
    let secondEntered = false;
    const secondPending = acquireAuthStoreTransactionLock(authPath, quickOptions).then((lock) => {
      secondEntered = true;
      return lock;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secondEntered).toBe(false);
    await first.release();

    const second = await secondPending;
    expect(secondEntered).toBe(true);
    await second.release();
  });

  it.runIf(process.platform !== "win32")(
    "recovers automatically when a lock owner is killed",
    async () => {
      const authPath = await createAuthPath();
      const lockPath = `${authPath}.lock.sqlite`;
      const readyPath = `${lockPath}.ready`;
      const source = [
        'const { DatabaseSync } = require("node:sqlite");',
        'const fs = require("node:fs");',
        "const db = new DatabaseSync(process.argv[1]);",
        'db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");',
        'fs.writeFileSync(process.argv[2], "ready\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const child = spawn(process.execPath, ["--no-warnings", "-e", source, lockPath, readyPath], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      children.push(child);
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.access(readyPath);
          break;
        } catch {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(
              `lock owner exited before acquiring lock: code=${child.exitCode} signal=${child.signalCode}`,
            );
          }
          if (attempt >= 500) {
            throw new Error("lock owner did not acquire the SQLite transaction within 5 seconds");
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }

      const childExited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      expect(child.kill("SIGKILL")).toBe(true);
      await childExited;

      const recovered = await acquireAuthStoreTransactionLock(authPath, quickOptions);
      await recovered.release();
    },
  );
});
