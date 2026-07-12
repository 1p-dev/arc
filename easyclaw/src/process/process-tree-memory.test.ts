import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { measureProcessTreeMemory } from "./process-tree-memory.js";

const roots: string[] = [];

function fakeProcess(root: string, pid: number, ppid: number, rssKiB: number): void {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status"), `Name:\ttest\nPPid:\t${ppid}\nVmRSS:\t${rssKiB} kB\n`);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("measureProcessTreeMemory", () => {
  it("sums the root and all descendants but excludes unrelated processes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-tree-"));
    roots.push(root);
    fakeProcess(root, 10, 1, 100);
    fakeProcess(root, 11, 10, 200);
    fakeProcess(root, 12, 11, 300);
    fakeProcess(root, 20, 1, 900);
    expect(measureProcessTreeMemory(10, root)).toEqual({
      rssBytes: 600 * 1024,
      processCount: 3,
    });
  });

  it("returns null when the root disappeared", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-tree-"));
    roots.push(root);
    expect(measureProcessTreeMemory(10, root)).toBeNull();
  });
});
