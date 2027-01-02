import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeTextFileAtomicSync } from "./json-file.js";
import { writeTextAtomic } from "./json-files.js";
import {
  pruneExpiredPending,
  readJsonFileStrict,
  removeOldPairingCopies,
  removeOldStateCopies,
  resolvePairingPaths,
  upsertPendingPairingRequest,
  writeJsonAtomic,
} from "./pairing-files.js";

describe("pairing file helpers", () => {
  it("resolves pairing file paths from explicit base dirs", () => {
    expect(resolvePairingPaths("/tmp/player-one-state", "devices")).toEqual({
      dir: path.join("/tmp/player-one-state", "devices"),
      pendingPath: path.join("/tmp/player-one-state", "devices", "pending.json"),
      pairedPath: path.join("/tmp/player-one-state", "devices", "paired.json"),
      revokedPath: path.join("/tmp/player-one-state", "devices", "revoked.json"),
    });
  });

  it("prunes only entries older than the ttl", () => {
    const pendingById = {
      stale: { ts: 10, requestId: "stale" },
      edge: { ts: 50, requestId: "edge" },
      fresh: { ts: 70, requestId: "fresh" },
    };

    pruneExpiredPending(pendingById, 100, 50);

    expect(pendingById).toEqual({
      edge: { ts: 50, requestId: "edge" },
      fresh: { ts: 70, requestId: "fresh" },
    });
  });

  it("reuses existing pending requests without persisting again", async () => {
    const persist = vi.fn(async () => undefined);
    const existing = { requestId: "req-1", deviceId: "device-1", ts: 1 };
    const pendingById = { "req-1": existing };

    await expect(
      upsertPendingPairingRequest({
        pendingById,
        isExisting: (pending) => pending.deviceId === "device-1",
        createRequest: vi.fn(() => ({ requestId: "req-2", deviceId: "device-1", ts: 2 })),
        isRepair: false,
        persist,
      }),
    ).resolves.toEqual({
      status: "pending",
      request: existing,
      created: false,
    });
    expect(persist).not.toHaveBeenCalled();
  });

  it("creates and persists new pending requests with the repair flag", async () => {
    const persist = vi.fn(async () => undefined);
    const createRequest = vi.fn((isRepair: boolean) => ({
      requestId: "req-2",
      deviceId: "device-2",
      ts: 2,
      isRepair,
    }));
    const pendingById: Record<string, { requestId: string; deviceId: string; ts: number; isRepair: boolean }> = {};

    await expect(
      upsertPendingPairingRequest({
        pendingById,
        isExisting: (pending) => pending.deviceId === "device-2",
        createRequest,
        isRepair: true,
        persist,
      }),
    ).resolves.toEqual({
      status: "pending",
      request: { requestId: "req-2", deviceId: "device-2", ts: 2, isRepair: true },
      created: true,
    });
    expect(createRequest).toHaveBeenCalledWith(true);
    expect(persist).toHaveBeenCalledOnce();
    expect(pendingById).toEqual({
      "req-2": { requestId: "req-2", deviceId: "device-2", ts: 2, isRepair: true },
    });
  });
});

describe("old temporary copies in a pairing store", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let baseDir: string;
  let dir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-pairing-copies-"));
    dir = path.join(baseDir, "devices");
    await fs.mkdir(dir);
  });
  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  async function file(name: string, ageMs: number): Promise<string> {
    const at = new Date(Date.now() - ageMs);
    await fs.writeFile(path.join(dir, name), "{}");
    await fs.utimes(path.join(dir, name), at, at);
    return name;
  }
  const left = async () => (await fs.readdir(dir)).toSorted();

  it("removes a copy of every file of the store once it is a day old, and leaves a newer one", async () => {
    const files = [
      "auth-sessions",
      "auth-users",
      "bootstrap",
      "companion-keys",
      "device-codes",
      "paired",
      "pending",
      "platform-sessions",
      "push-registrations",
      "push-voip-tokens",
      "revoked",
    ];
    const kept: string[] = [];
    for (const name of files) {
      await file(`${name}.json.${randomUUID()}.tmp`, DAY + 1_000);
      kept.push(await file(`${name}.json`, 30 * DAY));
      kept.push(await file(`${name}.json.${randomUUID()}.tmp`, DAY - 60_000));
    }

    expect(await removeOldPairingCopies("devices", { baseDir })).toBe(files.length);
    expect(await left()).toEqual(kept.toSorted());
  });

  it("knows the name the store's own writer gives a copy", async () => {
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("stopped"));
    const rm = vi.spyOn(fs, "rm").mockResolvedValueOnce(undefined);
    try {
      await expect(writeJsonAtomic(path.join(dir, "paired.json"), {})).rejects.toThrow("stopped");
    } finally {
      rename.mockRestore();
      rm.mockRestore();
    }
    expect(await left()).toHaveLength(1);

    expect(await removeOldPairingCopies("devices", { baseDir, nowMs: Date.now() + DAY + 1_000 })).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("knows the name the synchronous writer gives a copy", async () => {
    const rename = vi.spyOn(fsSync, "renameSync").mockImplementationOnce(() => {
      throw new Error("stopped");
    });
    const rm = vi.spyOn(fsSync, "rmSync").mockImplementationOnce(() => undefined);
    try {
      expect(() => writeTextFileAtomicSync(path.join(dir, "paired.json"), "{}")).toThrow("stopped");
    } finally {
      rename.mockRestore();
      rm.mockRestore();
    }
    const copies = await left();
    expect(copies).toHaveLength(1);

    expect(await removeOldPairingCopies("devices", { baseDir })).toBe(0);
    expect(await left()).toEqual(copies);
    expect(await removeOldPairingCopies("devices", { baseDir, nowMs: Date.now() + DAY + 1_000 })).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("leaves everything that is not exactly such a copy, however old", async () => {
    const id = randomUUID();
    const names = [
      "paired.json",
      "paired.json.bak",
      "pending.json",
      "revoked.json",
      `paired.json.${id}`,
      `paired.json.${id}.tmp.bak`,
      `paired.json.${id}.tmp2`,
      `paired.json.${id.slice(1)}.tmp`,
      `paired.json.x${id}.tmp`,
      `paired.json.1234.${id}.tmp`,
      `pairedXjson.${id}.tmp`,
      `.paired.json.${id}.tmp`,
      `paired.txt.${id}.tmp`,
      `json.${id}.tmp`,
      "paired.json.tmp",
      "paired.json.tmp-12",
      "paired.json.tmp-12-",
      "paired.json.tmp-12-x",
      "paired.json.tmp-12-3.bak",
      "paired.json.tmp-12-3-4",
      `paired.json.tmp-12-${id}`,
      "paired.txt.tmp-12-3",
      ".paired.json.tmp-12-3",
    ];
    for (const name of names) {
      await file(name, 30 * DAY);
    }
    // A folder and a link by that name are not copies either, nor is what the link points at.
    const folder = `paired.json.${randomUUID()}.tmp`;
    await fs.mkdir(path.join(dir, folder));
    const link = `paired.json.${randomUUID()}.tmp`;
    await fs.symlink(path.join(dir, "paired.json"), path.join(dir, link));
    const old = new Date(Date.now() - 30 * DAY);
    await fs.utimes(path.join(dir, folder), old, old);
    await fs.lutimes(path.join(dir, link), old, old);

    expect(await removeOldPairingCopies("devices", { baseDir })).toBe(0);
    expect(await left()).toEqual([...names, folder, link].toSorted());
  });

  it("answers 0 for a folder that is not there or cannot be read", async () => {
    expect(await removeOldPairingCopies("nowhere", { baseDir })).toBe(0);
    await fs.writeFile(path.join(baseDir, "a-file"), "");
    expect(await removeOldPairingCopies("a-file", { baseDir })).toBe(0);
  });

  it("goes on past a copy it cannot remove", async () => {
    await file(`paired.json.${randomUUID()}.tmp`, 2 * DAY);
    await file(`revoked.json.${randomUUID()}.tmp`, 2 * DAY);
    const unlink = vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("not permitted"));
    try {
      expect(await removeOldPairingCopies("devices", { baseDir })).toBe(1);
    } finally {
      unlink.mockRestore();
    }
    expect(await left()).toHaveLength(1);
  });
});

describe("old temporary copies of state files", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-state-copies-"));
  });
  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  async function writeAt(relPath: string, ageMs: number): Promise<string> {
    const full = path.join(baseDir, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, "{}");
    const at = new Date(Date.now() - ageMs);
    await fs.utimes(full, at, at);
    return full;
  }

  it("removes day-old temporary copies of state and config files while keeping live files and fresh copies", async () => {
    const oldCopies = [
      `node.json.${randomUUID()}.tmp`,
      `1p.json.4242.${randomUUID()}.tmp`,
      `.1p.json.previous.4242.${randomUUID()}.tmp`,
      `.legacy-config.json.previous.99.${randomUUID()}.tmp`,
      path.join("credentials", `gateway-cli-token.${randomUUID()}.tmp`),
      path.join("rclone", `rclone.conf.${randomUUID()}.tmp`),
      path.join("push", `apns-registrations.json.${randomUUID()}.tmp`),
    ];
    const kept = [
      "node.json",
      `node.json.${randomUUID()}.tmp`,
      "1p.json",
      "1p.json.bak",
      "1p.json.bak.1",
      "1p.json.good.2026-12-23",
      `.1p.json.previous.4242.${randomUUID()}.tmp`,
      path.join("credentials", "gateway-cli-token"),
      path.join("credentials", `gateway-cli-token.${randomUUID()}.tmp`),
      path.join("rclone", "rclone.conf"),
      path.join("rclone", `rclone.conf.${randomUUID()}.tmp`),
      path.join("push", "apns-registrations.json"),
      path.join("push", `apns-registrations.json.${randomUUID()}.tmp`),
    ];
    for (const rel of oldCopies) {
      await writeAt(rel, DAY + 1_000);
    }
    for (const rel of kept) {
      const age = rel.endsWith(".tmp") ? DAY - 60_000 : 30 * DAY;
      await writeAt(rel, age);
    }

    expect(await removeOldStateCopies({ baseDir, configPath: path.join(baseDir, "1p.json") })).toBe(oldCopies.length);
    for (const rel of oldCopies) {
      await expect(fs.lstat(path.join(baseDir, rel))).rejects.toThrow();
    }
    for (const rel of kept) {
      await expect(fs.lstat(path.join(baseDir, rel))).resolves.toBeDefined();
    }
  });

  it("matches copies produced by writeJsonAtomic and writeTextAtomic", async () => {
    const rename = vi.spyOn(fs, "rename").mockRejectedValue(new Error("stopped"));
    const rm = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
    try {
      await expect(writeJsonAtomic(path.join(baseDir, "node.json"), {})).rejects.toThrow("stopped");
      await expect(writeTextAtomic(path.join(baseDir, "credentials", "gateway-cli-token"), "sample\n")).rejects.toThrow(
        "stopped",
      );
      await expect(writeTextAtomic(path.join(baseDir, "rclone", "rclone.conf"), "[remote]\n")).rejects.toThrow(
        "stopped",
      );
      await expect(
        writeJsonAtomic(path.join(baseDir, "push", "apns-registrations.json"), { version: 1 }),
      ).rejects.toThrow("stopped");
    } finally {
      rename.mockRestore();
      rm.mockRestore();
    }

    expect(await removeOldStateCopies({ baseDir, configPath: path.join(baseDir, "1p.json") })).toBe(0);
    expect(
      await removeOldStateCopies({
        baseDir,
        configPath: path.join(baseDir, "1p.json"),
        nowMs: Date.now() + DAY + 1_000,
      }),
    ).toBe(4);
  });

  it("leaves non-matching files, directories, symlinks, and handles custom config paths", async () => {
    const id = randomUUID();
    const customDir = path.join(baseDir, "custom-cfg");
    const customConfig = path.join(customDir, "Custom_App.json5");
    await writeAt(path.join("custom-cfg", "Custom_App.json5"), 30 * DAY);
    await writeAt(path.join("custom-cfg", `.Custom_App.json5.previous.77.${id}.tmp`), 2 * DAY);
    await writeAt(path.join("custom-cfg", `Custom_App.json5.77.${id}.tmp`), 2 * DAY);
    await writeAt(path.join("custom-cfg", "Custom_App.json5.bak"), 30 * DAY);

    const nearMisses = [
      `other.json.${id}.tmp`,
      `node.json.${id}.tmp.bak`,
      `1p.json.${id}.tmp`,
      `.1p.json.previous.${id}.tmp`,
      path.join("credentials", `other-file.${id}.tmp`),
      path.join("rclone", `other.conf.${id}.tmp`),
      path.join("push", `other.json.${id}.tmp`),
    ];
    for (const rel of nearMisses) {
      await writeAt(rel, 30 * DAY);
    }

    const dirMatch = path.join(baseDir, `node.json.${randomUUID()}.tmp`);
    await fs.mkdir(dirMatch);
    const liveNode = await writeAt("node.json", 30 * DAY);
    const linkMatch = path.join(baseDir, `node.json.${randomUUID()}.tmp`);
    await fs.symlink(liveNode, linkMatch);
    const old = new Date(Date.now() - 30 * DAY);
    await fs.utimes(dirMatch, old, old);
    await fs.lutimes(linkMatch, old, old);

    expect(await removeOldStateCopies({ baseDir, configPath: customConfig })).toBe(2);
    for (const rel of nearMisses) {
      await expect(fs.lstat(path.join(baseDir, rel))).resolves.toBeDefined();
    }
    await expect(fs.lstat(dirMatch)).resolves.toBeDefined();
    await expect(fs.lstat(linkMatch)).resolves.toBeDefined();
    await expect(fs.lstat(liveNode)).resolves.toBeDefined();
    await expect(fs.lstat(customConfig)).resolves.toBeDefined();
    await expect(fs.lstat(`${customConfig}.bak`)).resolves.toBeDefined();
  });
});

describe("readJsonFileStrict", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-strict-read-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  function makeErrno(code: string, filePath: string): NodeJS.ErrnoException {
    const err = new Error(`${code}: ${filePath}`) as NodeJS.ErrnoException;
    err.code = code;
    err.path = filePath;
    return err;
  }

  it("returns null for a missing file and for invalid JSON", async () => {
    expect(await readJsonFileStrict(path.join(baseDir, "missing.json"))).toBeNull();

    const invalidPath = path.join(baseDir, "invalid.json");
    await fs.writeFile(invalidPath, "{not-valid-json", "utf8");
    expect(await readJsonFileStrict(invalidPath)).toBeNull();
  });

  it.each(["EMFILE", "EACCES"] as const)("retries once and succeeds on a transient %s read error", async (code) => {
    const targetPath = path.join(baseDir, "state.json");
    await fs.writeFile(targetPath, JSON.stringify({ ok: true }), "utf8");

    const originalReadFile = fs.readFile.bind(fs);
    let attempts = 0;
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === targetPath) {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(makeErrno(code, targetPath));
        }
      }
      return originalReadFile(filePath, options);
    }) as typeof fs.readFile);

    try {
      await expect(readJsonFileStrict<{ ok: boolean }>(targetPath)).resolves.toEqual({ ok: true });
      expect(attempts).toBe(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it.each(["EMFILE", "EACCES"] as const)("throws after one retry on a lasting %s read error", async (code) => {
    const targetPath = path.join(baseDir, "state.json");
    await fs.writeFile(targetPath, JSON.stringify({ ok: true }), "utf8");

    const originalReadFile = fs.readFile.bind(fs);
    let attempts = 0;
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === targetPath) {
        attempts += 1;
        return Promise.reject(makeErrno(code, targetPath));
      }
      return originalReadFile(filePath, options);
    }) as typeof fs.readFile);

    try {
      await expect(readJsonFileStrict(targetPath)).rejects.toMatchObject({ code });
      expect(attempts).toBe(2);
    } finally {
      readSpy.mockRestore();
    }
  });
});
