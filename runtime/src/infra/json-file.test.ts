import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTempDir } from "../test-helpers/temp-dir.js";
import { loadJsonFile, saveJsonFile, saveJsonFileAtomicAsync } from "./json-file.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("json-file helpers", () => {
  it("returns undefined for missing and invalid JSON files", async () => {
    await withTempDir({ prefix: "player-one-json-file-" }, async (root) => {
      const pathname = path.join(root, "config.json");
      expect(loadJsonFile(pathname)).toBeUndefined();

      fs.writeFileSync(pathname, "{", "utf8");
      expect(loadJsonFile(pathname)).toBeUndefined();
    });
  });

  it("returns undefined when the target path is a directory", async () => {
    await withTempDir({ prefix: "player-one-json-file-" }, async (root) => {
      const pathname = path.join(root, "config-dir");
      fs.mkdirSync(pathname);

      expect(loadJsonFile(pathname)).toBeUndefined();
    });
  });

  it("creates parent dirs, writes a trailing newline, and loads the saved object", async () => {
    await withTempDir({ prefix: "player-one-json-file-" }, async (root) => {
      const pathname = path.join(root, "nested", "config.json");
      saveJsonFile(pathname, { enabled: true, count: 2 });

      const raw = fs.readFileSync(pathname, "utf8");
      expect(raw.endsWith("\n")).toBe(true);
      expect(loadJsonFile(pathname)).toEqual({ enabled: true, count: 2 });

      const fileMode = fs.statSync(pathname).mode & 0o777;
      const dirMode = fs.statSync(path.dirname(pathname)).mode & 0o777;
      if (process.platform === "win32") {
        expect(fileMode & 0o111).toBe(0);
      } else {
        expect(fileMode).toBe(0o600);
        expect(dirMode).toBe(0o700);
      }
    });
  });

  it("overwrites existing JSON files with the latest payload", async () => {
    await withTempDir({ prefix: "player-one-json-file-" }, async (root) => {
      const pathname = path.join(root, "config.json");
      fs.writeFileSync(pathname, '{"enabled":false}\n', "utf8");

      saveJsonFile(pathname, { enabled: true, count: 2 });

      expect(loadJsonFile(pathname)).toEqual({ enabled: true, count: 2 });
    });
  });

  it("saveJsonFileAtomicAsync writes atomically with trailing newline, 0600 mode, and fsync off the loop", async () => {
    await withTempDir({ prefix: "player-one-json-file-async-" }, async (root) => {
      const pathname = path.join(root, "nested", "store.json");
      const syncFsyncSpy = vi.spyOn(fs, "fsyncSync");

      await saveJsonFileAtomicAsync(pathname, { version: 1, ok: true });

      expect(syncFsyncSpy).not.toHaveBeenCalled();
      const raw = fs.readFileSync(pathname, "utf8");
      expect(raw.endsWith("\n")).toBe(true);
      expect(loadJsonFile(pathname)).toEqual({ version: 1, ok: true });
      const fileMode = fs.statSync(pathname).mode & 0o777;
      if (process.platform === "win32") {
        expect(fileMode & 0o111).toBe(0);
      } else {
        expect(fileMode).toBe(0o600);
      }
      expect(fs.readdirSync(path.dirname(pathname)).filter((name) => name.includes(".tmp-"))).toEqual([]);
    });
  });

  it("saveJsonFileAtomicAsync preserves the existing file and removes temp file when sync fails", async () => {
    await withTempDir({ prefix: "player-one-json-file-async-err-" }, async (root) => {
      const pathname = path.join(root, "store.json");
      const initial = '{\n  "keep": true\n}\n';
      fs.writeFileSync(pathname, initial, "utf8");

      const origOpen = fsPromises.open.bind(fsPromises);
      vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof fsPromises.open>) => {
        const handle = await origOpen(...args);
        if (String(args[0]).includes(".tmp-")) {
          handle.sync = async () => {
            throw new Error("disk sync failed");
          };
        }
        return handle;
      });

      await expect(saveJsonFileAtomicAsync(pathname, { keep: false })).rejects.toThrow("disk sync failed");
      expect(fs.readFileSync(pathname, "utf8")).toBe(initial);
      expect(fs.readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual([]);
    });
  });
});
