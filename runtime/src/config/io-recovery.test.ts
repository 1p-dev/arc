import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, loadConfig, readGatewayBootConfigSnapshot } from "./config.js";
import { clearConfigRecoveryAttempted, recoverConfigFromBackupRing, type ConfigRecoveryDeps } from "./io-recovery.js";
import { withEnvOverride, withTempHomeConfig } from "./test-helpers.js";

// Fresh module instance per test so the process opt-in flag starts unset.
async function importFreshRecoveryModule() {
  vi.resetModules();
  return await import("./io-recovery.js");
}

describe("config recovery gating", () => {
  it("is disabled by default outside the gateway process", async () => {
    const mod = await importFreshRecoveryModule();
    expect(mod.isConfigRecoveryEnabled({})).toBe(false);
  });

  it("is enabled after the gateway process opts in", async () => {
    const mod = await importFreshRecoveryModule();
    mod.enableConfigRecoveryForThisProcess();
    expect(mod.isConfigRecoveryEnabled({})).toBe(true);
  });

  it("env override forces recovery off even in the gateway", async () => {
    const mod = await importFreshRecoveryModule();
    mod.enableConfigRecoveryForThisProcess();
    expect(mod.isConfigRecoveryEnabled({ PLAYER_ONE_CONFIG_RECOVERY: "0" })).toBe(false);
    expect(mod.isConfigRecoveryEnabled({ PLAYER_ONE_CONFIG_RECOVERY: "off" })).toBe(false);
  });

  it("env override forces recovery on outside the gateway", async () => {
    const mod = await importFreshRecoveryModule();
    expect(mod.isConfigRecoveryEnabled({ PLAYER_ONE_CONFIG_RECOVERY: "1" })).toBe(true);
  });

  it("an empty env value falls back to the process opt-in", async () => {
    const mod = await importFreshRecoveryModule();
    expect(mod.isConfigRecoveryEnabled({ PLAYER_ONE_CONFIG_RECOVERY: "  " })).toBe(false);
    mod.enableConfigRecoveryForThisProcess();
    expect(mod.isConfigRecoveryEnabled({ PLAYER_ONE_CONFIG_RECOVERY: "  " })).toBe(true);
  });
});

type FakeFile = { content: string; uid: number; gid: number };

function buildFakeFs(initial: Record<string, FakeFile>) {
  const files = new Map<string, FakeFile>(Object.entries(initial));
  const chownCalls: Array<{ path: string; uid: number; gid: number }> = [];
  const fake = {
    existsSync: (p: string) => files.has(p),
    readFileSync: (p: string) => {
      const f = files.get(p);
      if (!f) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return f.content;
    },
    statSync: (p: string) => {
      const f = files.get(p);
      if (!f) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return { size: Buffer.byteLength(f.content, "utf-8"), uid: f.uid, gid: f.gid };
    },
    copyFileSync: (src: string, dest: string) => {
      const f = files.get(src);
      if (!f) {
        throw Object.assign(new Error(`ENOENT: ${src}`), { code: "ENOENT" });
      }
      // A copy is created by the RECOVERING process's user, not the original owner.
      files.set(dest, { content: f.content, uid: 0, gid: 0 });
    },
    writeFileSync: (p: string, content: string) => {
      files.set(p, { content, uid: 0, gid: 0 });
    },
    renameSync: (src: string, dest: string) => {
      const f = files.get(src);
      if (!f) {
        throw Object.assign(new Error(`ENOENT: ${src}`), { code: "ENOENT" });
      }
      files.delete(src);
      files.set(dest, f);
    },
    unlinkSync: (p: string) => {
      files.delete(p);
    },
    chmodSync: () => {},
    chownSync: (p: string, uid: number, gid: number) => {
      const f = files.get(p);
      if (!f) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      f.uid = uid;
      f.gid = gid;
      chownCalls.push({ path: p, uid, gid });
    },
    appendFileSync: (p: string, line: string) => {
      const f = files.get(p);
      if (f) {
        f.content += line;
      } else {
        files.set(p, { content: line, uid: 0, gid: 0 });
      }
    },
  };
  const deps: ConfigRecoveryDeps = {
    fs: fake as unknown as ConfigRecoveryDeps["fs"],
    json5: { parse: (raw: string) => JSON.parse(raw) },
  };
  return { files, chownCalls, deps };
}

describe("recoverConfigFromBackupRing", () => {
  const CONFIG = "/state/1p.json";

  beforeEach(() => {
    clearConfigRecoveryAttempted();
  });

  it("restores the first parseable backup when no candidate validator is given", () => {
    const { files, deps } = buildFakeFs({
      [CONFIG]: { content: "{ definitely broken", uid: 1000, gid: 1000 },
      [`${CONFIG}.bak`]: { content: `{"a":1}`, uid: 1000, gid: 1000 },
    });
    const record = recoverConfigFromBackupRing(CONFIG, "parse: test", deps);
    expect(record).not.toBeNull();
    expect(record?.restoredFrom).toBe(`${CONFIG}.bak`);
    expect(files.get(CONFIG)?.content).toBe(`{"a":1}`);
  });

  it("leaves the live file untouched when no backup passes the candidate validator", () => {
    const original = `{"live": true}`;
    const { files, deps } = buildFakeFs({
      [CONFIG]: { content: original, uid: 1000, gid: 1000 },
      [`${CONFIG}.bak`]: { content: `{"bak":1}`, uid: 1000, gid: 1000 },
      [`${CONFIG}.bak.1`]: { content: `{"bak":2}`, uid: 1000, gid: 1000 },
    });
    const record = recoverConfigFromBackupRing(CONFIG, "schema-invalid: test", deps, {
      validateCandidate: () => false,
    });
    expect(record).toBeNull();
    expect(files.get(CONFIG)?.content).toBe(original);
    expect([...files.keys()].filter((k) => k.includes(".broken."))).toEqual([]);
  });

  it("skips backups the validator rejects and restores the first one it accepts", () => {
    const { files, deps } = buildFakeFs({
      [CONFIG]: { content: `{"live": true}`, uid: 1000, gid: 1000 },
      [`${CONFIG}.bak`]: { content: `{"bak":1}`, uid: 1000, gid: 1000 },
      [`${CONFIG}.bak.1`]: { content: `{"bak":2}`, uid: 1000, gid: 1000 },
    });
    const record = recoverConfigFromBackupRing(CONFIG, "schema-invalid: test", deps, {
      validateCandidate: (raw) => raw === `{"bak":2}`,
    });
    expect(record?.restoredFrom).toBe(`${CONFIG}.bak.1`);
    expect(files.get(CONFIG)?.content).toBe(`{"bak":2}`);
  });

  it("preserves the original file's uid/gid on the restored config and the .broken copy", () => {
    const { files, chownCalls, deps } = buildFakeFs({
      [CONFIG]: { content: "{ broken", uid: 1000, gid: 1000 },
      [`${CONFIG}.bak`]: { content: `{"a":1}`, uid: 1000, gid: 1000 },
    });
    const record = recoverConfigFromBackupRing(CONFIG, "parse: test", deps);
    expect(record).not.toBeNull();
    expect(files.get(CONFIG)?.uid).toBe(1000);
    expect(files.get(record!.brokenPath)?.uid).toBe(1000);
    expect(chownCalls.map((c) => c.path).toSorted()).toEqual([CONFIG, record!.brokenPath].toSorted());
  });
});

describe("boot-only config recovery wiring", () => {
  beforeEach(() => {
    clearConfigCache();
    clearConfigRecoveryAttempted();
    vi.restoreAllMocks();
  });

  const VALID = { agents: { list: [{ id: "main" }] } };
  const INVALID = { agents: { list: [{ id: "main" }] }, nope: true };

  it("does NOT recover through plain loadConfig even when recovery is enabled", async () => {
    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHomeConfig(INVALID, async ({ configPath }) => {
        await fs.writeFile(`${configPath}.bak`, JSON.stringify(VALID), "utf-8");
        const before = await fs.readFile(configPath, "utf-8");
        vi.spyOn(console, "error").mockImplementation(() => {});
        expect(() => loadConfig()).toThrowError(/Invalid config/);
        expect(await fs.readFile(configPath, "utf-8")).toBe(before);
        const siblings = await fs.readdir(path.dirname(configPath));
        expect(siblings.filter((f) => f.includes(".broken."))).toEqual([]);
      });
    });
  });

  it("recovers a schema-invalid config from a VALID backup when recovery is enabled", async () => {
    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHomeConfig(INVALID, async ({ configPath }) => {
        await fs.writeFile(`${configPath}.bak`, JSON.stringify(VALID), "utf-8");
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const snapshot = await readGatewayBootConfigSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.config.agents?.list?.[0]?.id).toBe("main");
        const restored = JSON.parse(await fs.readFile(configPath, "utf-8"));
        expect(restored.nope).toBeUndefined();
        const siblings = await fs.readdir(path.dirname(configPath));
        expect(siblings.some((f) => f.includes(".broken."))).toBe(true);
      });
    });
  });

  it("refuses to swap when the backup fails validation the same way (environmental failure)", async () => {
    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHomeConfig(INVALID, async ({ configPath }) => {
        await fs.writeFile(`${configPath}.bak`, JSON.stringify(INVALID), "utf-8");
        const before = await fs.readFile(configPath, "utf-8");
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const snapshot = await readGatewayBootConfigSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.sanitized).toBe(true);
        expect(await fs.readFile(configPath, "utf-8")).toBe(before);
        const siblings = await fs.readdir(path.dirname(configPath));
        expect(siblings.filter((f) => f.includes(".broken."))).toEqual([]);
      });
    });
  });

  it("still recovers a PARSE-broken config from a backup that parses (no schema gate)", async () => {
    await withEnvOverride({ PLAYER_ONE_CONFIG_RECOVERY: "1" }, async () => {
      await withTempHomeConfig(VALID, async ({ configPath }) => {
        await fs.writeFile(configPath, "{ this is not json", "utf-8");
        await fs.writeFile(`${configPath}.bak`, JSON.stringify(VALID), "utf-8");
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const snapshot = await readGatewayBootConfigSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.config.agents?.list?.[0]?.id).toBe("main");
      });
    });
  });
});
