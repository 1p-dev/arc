// Hostile checks for the sweep of harness MCP credential folders at gateway start (security review of lane G, L4 and
// N2): a gone gateway's folder goes, a running one's never, a reused pid or another pid namespace is told apart, and a
// link is never followed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessMcpFolderPrefix, type ProcessIdentity, sweepStaleHarnessMcpFolders } from "./mcp-credential-sweep.js";

let tmp: string;
let outside: string;
const NS = "4026531836";
const GONE = 999_991;
const RUNNING = 999_992;
/** This namespace: RUNNING started at tick 500; GONE is not there. */
const identity: ProcessIdentity = {
  namespace: () => NS,
  startOf: (pid) => (pid === RUNNING ? "500" : pid === process.pid ? "42" : undefined),
};

function folder(name: string, file = "auth-x"): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, file), "Bearer revoked\n", { mode: 0o600 });
  return dir;
}

function sweep(): Promise<number> {
  return sweepStaleHarnessMcpFolders({ tmpDir: () => tmp, identity });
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
  it("names a folder for the process that makes it: its pid namespace, pid and start time", () => {
    expect(harnessMcpFolderPrefix(identity)).toBe(`p1mcp-${NS}-${process.pid}-42-`);
    // The kernel's own reading names this process the same way each time.
    expect(harnessMcpFolderPrefix()).toBe(harnessMcpFolderPrefix());
    expect(harnessMcpFolderPrefix()).toMatch(new RegExp(`^p1mcp-\\d+-${process.pid}-\\d+-$`, "u"));
  });

  it("takes a gone gateway's folder and leaves a running one's and this one's", async () => {
    const gone = folder(`p1mcp-${NS}-${GONE}-77-aB3dE9`);
    const running = folder(`p1mcp-${NS}-${RUNNING}-500-aB3dE9`);
    const mine = folder(`p1mcp-${NS}-${process.pid}-42-aB3dE9`);
    const other = folder("not-p1mcp-aB3dE9");
    expect(await sweep()).toBe(1);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(running)).toBe(true);
    expect(fs.existsSync(mine)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  // N2: a restarted container gateway can get the pid a gone one had; the start time tells them apart.
  it("takes a folder whose pid now belongs to a process started at another time", async () => {
    const reused = folder(`p1mcp-${NS}-${RUNNING}-499-aB3dE9`);
    expect(await sweep()).toBe(1);
    expect(fs.existsSync(reused)).toBe(false);
  });

  // N2: a pid means nothing in another pid namespace, so that namespace's own gateway sweeps its folders.
  it("leaves a folder made in another pid namespace, whatever its pid looks like here", async () => {
    const elsewhere = folder(`p1mcp-4026532999-${GONE}-77-aB3dE9`);
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(elsewhere, dayAgo, dayAgo);
    expect(await sweep()).toBe(0);
    expect(fs.existsSync(elsewhere)).toBe(true);
  });

  it("takes a folder named an older way only once it is a day old", async () => {
    const fresh = folder("p1mcp-Fr3sh1");
    const old = folder("p1mcp-0ld0ne");
    const pidOnlyFresh = folder(`p1mcp-${GONE}-Fr3sh2`);
    const pidOnlyOld = folder(`p1mcp-${GONE}-0ld0n2`);
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(old, dayAgo, dayAgo);
    fs.utimesSync(pidOnlyOld, dayAgo, dayAgo);
    expect(await sweep()).toBe(2);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(pidOnlyFresh)).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(pidOnlyOld)).toBe(false);
  });

  it("follows no link: one in a folder's place is left, and one inside goes as itself", async () => {
    if (process.platform === "win32") {
      return;
    }
    // A link named as a gone gateway's folder, pointing out: never followed, nothing outside removed.
    fs.symlinkSync(outside, path.join(tmp, `p1mcp-${NS}-${GONE}-77-L1nkd0`));
    // A link inside a gone gateway's folder, to a file outside: removed as a link.
    const gone = folder(`p1mcp-${NS}-${GONE}-77-aB3dE9`);
    fs.symlinkSync(path.join(outside, "keep"), path.join(gone, "planted"));
    fs.symlinkSync(outside, path.join(gone, "planted-dir"));
    expect(await sweep()).toBe(1);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.lstatSync(path.join(tmp, `p1mcp-${NS}-${GONE}-77-L1nkd0`)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("x");
  });

  it("never throws, a temp folder that cannot be read included", async () => {
    expect(await sweepStaleHarnessMcpFolders({ tmpDir: () => path.join(tmp, "missing") })).toBe(0);
  });
});
