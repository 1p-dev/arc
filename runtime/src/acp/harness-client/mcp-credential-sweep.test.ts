// Hostile checks for the sweep of harness MCP credential folders at gateway start (security review of lane G, L4): a
// gone gateway's folder goes, a running one's never, and a link is never followed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessMcpFolderPrefix, sweepStaleHarnessMcpFolders } from "./mcp-credential-sweep.js";

let tmp: string;
let outside: string;
const GONE = 999_991;
const RUNNING = 999_992;
const alive = (pid: number) => pid === RUNNING;

function folder(name: string, file = "auth-x"): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, file), "Bearer revoked\n", { mode: 0o600 });
  return dir;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p1-sweep-test-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "p1-sweep-outside-"));
  fs.writeFileSync(path.join(outside, "keep"), "x");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("the sweep of harness MCP credential folders", () => {
  it("names a folder for the process that makes it", () => {
    expect(harnessMcpFolderPrefix()).toBe(`p1mcp-${process.pid}-`);
  });

  it("takes a gone gateway's folder and leaves a running one's and this one's", async () => {
    const gone = folder(`p1mcp-${GONE}-aB3dE9`);
    const running = folder(`p1mcp-${RUNNING}-aB3dE9`);
    const mine = folder(`p1mcp-${process.pid}-aB3dE9`);
    const other = folder("not-p1mcp-aB3dE9");
    expect(await sweepStaleHarnessMcpFolders({ tmpDir: () => tmp, alive })).toBe(1);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(running)).toBe(true);
    expect(fs.existsSync(mine)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it("takes a folder named the older way only once it is a day old", async () => {
    const fresh = folder("p1mcp-Fr3sh1");
    const old = folder("p1mcp-0ld0ne");
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, dayAgo, dayAgo);
    expect(await sweepStaleHarnessMcpFolders({ tmpDir: () => tmp, alive })).toBe(1);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
  });

  it("follows no link: one in a folder's place is left, and one inside goes as itself", async () => {
    if (process.platform === "win32") {
      return;
    }
    // A link named as a gone gateway's folder, pointing out: never followed, nothing outside removed.
    fs.symlinkSync(outside, path.join(tmp, `p1mcp-${GONE}-L1nkd0`));
    // A link inside a gone gateway's folder, to a file outside: removed as a link.
    const gone = folder(`p1mcp-${GONE}-aB3dE9`);
    fs.symlinkSync(path.join(outside, "keep"), path.join(gone, "planted"));
    fs.symlinkSync(outside, path.join(gone, "planted-dir"));
    expect(await sweepStaleHarnessMcpFolders({ tmpDir: () => tmp, alive })).toBe(1);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.lstatSync(path.join(tmp, `p1mcp-${GONE}-L1nkd0`)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("x");
  });

  it("never throws, a temp folder that cannot be read included", async () => {
    expect(await sweepStaleHarnessMcpFolders({ tmpDir: () => path.join(tmp, "missing") })).toBe(0);
  });
});
