import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTempHome } from "./home-env.test-harness.js";
import { createConfigIO, whenOwnerDisplaySecretPersisted } from "./io.js";

const HASH_MODE_CONFIG = JSON.stringify({ commands: { ownerDisplay: "hash" } }, null, 2);

function createIo(home: string, fsModule?: typeof nodeFs) {
  return createConfigIO({
    env: {} as NodeJS.ProcessEnv,
    homedir: () => home,
    logger: { warn: () => {}, error: () => {} },
    ...(fsModule ? { fs: fsModule } : {}),
  });
}

async function seedHashModeConfig(home: string): Promise<string> {
  const configPath = path.join(home, ".openclaw", "openclaw.json");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, HASH_MODE_CONFIG, "utf-8");
  return configPath;
}

/** node:fs with the config write audit append held open for `delayMs`. */
function fsWithSlowAuditAppend(delayMs: number): typeof nodeFs {
  return {
    ...nodeFs,
    promises: {
      ...nodeFs.promises,
      appendFile: async (...args: Parameters<typeof nodeFs.promises.appendFile>) => {
        await sleep(delayMs);
        return await nodeFs.promises.appendFile(...args);
      },
    },
  } as typeof nodeFs;
}

/** Every path under the state directory, relative and sorted. */
async function listStateDir(stateDir: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(stateDir, prefix), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    found.push(rel);
    if (entry.isDirectory()) {
      found.push(...(await listStateDir(stateDir, rel)));
    }
  }
  return found.sort();
}

async function readPersistedSecret(configPath: string): Promise<string | undefined> {
  const raw = await fs.readFile(configPath, "utf-8").catch(() => "{}");
  return (JSON.parse(raw) as { commands?: { ownerDisplaySecret?: string } }).commands
    ?.ownerDisplaySecret;
}

async function waitUntilSecretIsReadable(configPath: string, secret: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await readPersistedSecret(configPath)) === secret) {
      return;
    }
    await sleep(5);
  }
  throw new Error("timed out waiting for ownerDisplaySecret to reach the config file");
}

describe("config io owner display secret autofill", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("auto-generates and persists commands.ownerDisplaySecret in hash mode", async () => {
    await withTempHome("easy-owner-display-secret-", async (home) => {
      const configPath = await seedHashModeConfig(home);
      const io = createIo(home);

      const cfg = io.loadConfig();
      const secret = cfg.commands?.ownerDisplaySecret;
      expect(secret).toMatch(/^[a-f0-9]{64}$/);

      // `loadConfig()` is synchronous and returns while the write that stores
      // the secret is still running, so wait for the writer rather than poll
      // the file.
      await whenOwnerDisplaySecretPersisted(io.configPath);
      expect(await readPersistedSecret(configPath)).toBe(secret);

      const cfgReloaded = io.loadConfig();
      expect(cfgReloaded.commands?.ownerDisplaySecret).toBe(secret);
    });
  });

  it("keeps writing to the state directory after the secret is readable, and the handle waits", async () => {
    await withTempHome("easy-owner-display-secret-teardown-", async (home) => {
      const stateDir = path.join(home, ".openclaw");
      const configPath = await seedHashModeConfig(home);
      const auditLog = path.join(stateDir, "logs", "config-audit.jsonl");
      // Widen the window the config file's own publication opens: the config
      // is replaced by rename, and the `.bak` rotation and the audit append
      // both come afterwards.
      const io = createIo(home, fsWithSlowAuditAppend(400));

      const secret = io.loadConfig().commands?.ownerDisplaySecret ?? "";
      expect(secret).toMatch(/^[a-f0-9]{64}$/);

      // The secret is readable and the writer is demonstrably NOT done. A
      // teardown that keyed off the config file alone removed the directory
      // here, and `rmdir` came back ENOTEMPTY (#670).
      await waitUntilSecretIsReadable(configPath, secret);
      expect(nodeFs.existsSync(auditLog)).toBe(false);

      await whenOwnerDisplaySecretPersisted(io.configPath);

      // Both late writes have landed. This is also the control for the
      // quiescence check below: the directory really is written by this flow.
      const settled = await listStateDir(stateDir);
      expect(settled).toContain("openclaw.json.bak");
      expect(settled).toContain("logs/config-audit.jsonl");

      // And nothing arrives after them, so the directory is safe to remove.
      await sleep(250);
      expect(await listStateDir(stateDir)).toEqual(settled);
    });
  });
});
