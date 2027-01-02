import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RUN_NOTICE_URL_DIRNAME,
  removeRunNoticeUrlFile,
  runNoticeUrlDir,
  runNoticeUrlFilePath,
  sweepRunNoticeUrlFiles,
  writeRunNoticeUrlFile,
} from "./url-file.js";

/**
 * A run notice's URL is handed over as a file the runtime writes: one per
 * endpoint, 0600 in a 0700 folder, never through a symlink, never over
 * another file, and removed when its endpoint ends.
 */

const URL_A = "https://arc.example.com/webhooks/rn_FileFixtureAAAAAAAAAAAA"; // secret-scan-ok: synthetic fixture
const URL_B = "https://arc.example.com/webhooks/rn_FileFixtureBBBBBBBBBBBB"; // secret-scan-ok: synthetic fixture

let stateDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-notice-url-file-"));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const mode = (p: string) => fs.statSync(p).mode & 0o777;

describe("run-notice URL files", () => {
  it("writes the URL alone, mode 0600, in a 0700 folder under the state dir, and returns its path", () => {
    const file = writeRunNoticeUrlFile("whk_aaa111", URL_A, stateDir);
    expect(file).toBe(path.join(stateDir, RUN_NOTICE_URL_DIRNAME, "whk_aaa111.url"));
    expect(fs.readFileSync(file, "utf8")).toBe(`${URL_A}\n`);
    expect(mode(file)).toBe(0o600);
    expect(mode(runNoticeUrlDir(stateDir))).toBe(0o700);
  });

  it("gives each endpoint its own file: two notices never share a path, and ending one leaves the other", () => {
    const a = writeRunNoticeUrlFile("whk_aaa111", URL_A, stateDir);
    const b = writeRunNoticeUrlFile("whk_bbb222", URL_B, stateDir);
    expect(a).not.toBe(b);
    expect(removeRunNoticeUrlFile("whk_aaa111", stateDir)).toBe(true);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.readFileSync(b, "utf8")).toBe(`${URL_B}\n`);
  });

  it("never overwrites an existing file or writes through a symlink planted at its path", () => {
    const dir = runNoticeUrlDir(stateDir);
    fs.mkdirSync(dir, { mode: 0o700 });
    const elsewhere = path.join(stateDir, "elsewhere.txt");
    fs.writeFileSync(elsewhere, "keep me");
    fs.symlinkSync(elsewhere, path.join(dir, "whk_planted.url"));
    expect(() => writeRunNoticeUrlFile("whk_planted", URL_A, stateDir)).toThrow();
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("keep me");

    writeRunNoticeUrlFile("whk_once", URL_A, stateDir);
    expect(() => writeRunNoticeUrlFile("whk_once", URL_B, stateDir)).toThrow();
    expect(fs.readFileSync(runNoticeUrlFilePath("whk_once", stateDir), "utf8")).toBe(`${URL_A}\n`);
  });

  it("refuses a notice folder that is a symlink", () => {
    const target = path.join(stateDir, "target");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, runNoticeUrlDir(stateDir));
    expect(() => writeRunNoticeUrlFile("whk_aaa111", URL_A, stateDir)).toThrow(/not a plain folder/);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("tightens a loose folder mode before writing", () => {
    fs.mkdirSync(runNoticeUrlDir(stateDir), { mode: 0o755 });
    fs.chmodSync(runNoticeUrlDir(stateDir), 0o755);
    writeRunNoticeUrlFile("whk_aaa111", URL_A, stateDir);
    expect(mode(runNoticeUrlDir(stateDir))).toBe(0o700);
  });

  it.each(["../escape", "whk_a/b", "notanid", "", "whk_"])("refuses %j as an endpoint id", (id) => {
    expect(() => writeRunNoticeUrlFile(id, URL_A, stateDir)).toThrow();
    expect(removeRunNoticeUrlFile(id, stateDir)).toBe(false);
  });

  it.each(["", "not a url", "https://a.example/x y", "file:///etc/passwd"])("refuses %j as a URL", (url) => {
    expect(() => writeRunNoticeUrlFile("whk_aaa111", url, stateDir)).toThrow();
  });

  it("sweeps only the files of ended endpoints, and nothing that is not an endpoint's file", () => {
    const live = writeRunNoticeUrlFile("whk_live1", URL_A, stateDir);
    const ended = writeRunNoticeUrlFile("whk_ended1", URL_B, stateDir);
    const stranger = path.join(runNoticeUrlDir(stateDir), "README");
    fs.writeFileSync(stranger, "not ours");
    expect(sweepRunNoticeUrlFiles((id) => id === "whk_live1", stateDir)).toBe(1);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(ended)).toBe(false);
    expect(fs.existsSync(stranger)).toBe(true);
  });

  it("keeps a file when the registry cannot say, and sweeps nothing through a symlinked folder", () => {
    const live = writeRunNoticeUrlFile("whk_live1", URL_A, stateDir);
    expect(
      sweepRunNoticeUrlFiles(() => {
        throw new Error("db busy");
      }, stateDir),
    ).toBe(0);
    expect(fs.existsSync(live)).toBe(true);

    const other = fs.mkdtempSync(path.join(os.tmpdir(), "run-notice-other-"));
    try {
      fs.writeFileSync(path.join(other, "whk_victim.url"), "x");
      const linked = fs.mkdtempSync(path.join(os.tmpdir(), "run-notice-linked-"));
      fs.symlinkSync(other, path.join(linked, RUN_NOTICE_URL_DIRNAME));
      expect(sweepRunNoticeUrlFiles(() => false, linked)).toBe(0);
      expect(fs.existsSync(path.join(other, "whk_victim.url"))).toBe(true);
      fs.rmSync(linked, { recursive: true, force: true });
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("sweeps nothing when there is no folder yet", () => {
    expect(sweepRunNoticeUrlFiles(() => false, stateDir)).toBe(0);
  });
});
