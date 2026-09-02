import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listUnixProcessTreePids } from "./unix-process-tree.js";

const tempRoots: string[] = [];

function createProcFixture(entries: Array<{ pid: number; ppid: number }>) {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "easy-proc-tree-"));
  tempRoots.push(procRoot);
  for (const entry of entries) {
    const processDir = path.join(procRoot, String(entry.pid));
    fs.mkdirSync(processDir);
    fs.writeFileSync(
      path.join(processDir, "status"),
      `Name:\tfixture\nPid:\t${entry.pid}\nPPid:\t${entry.ppid}\n`,
    );
  }
  return procRoot;
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T> | T): Promise<T> {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  }
}

afterEach(() => {
  for (const procRoot of tempRoots.splice(0)) {
    fs.rmSync(procRoot, { recursive: true, force: true });
  }
});

describe("listUnixProcessTreePids", () => {
  it("returns Linux descendants deepest first", async () => {
    const procRoot = createProcFixture([
      { pid: 100, ppid: 1 },
      { pid: 101, ppid: 100 },
      { pid: 102, ppid: 101 },
      { pid: 103, ppid: 100 },
      { pid: 200, ppid: 1 },
    ]);

    await withPlatform("linux", () => {
      expect(listUnixProcessTreePids(100, { procRoot })).toEqual([102, 101, 103]);
    });
  });

  it("returns no descendants when the root is absent", async () => {
    const procRoot = createProcFixture([{ pid: 200, ppid: 1 }]);

    await withPlatform("linux", () => {
      expect(listUnixProcessTreePids(100, { procRoot })).toEqual([]);
    });
  });
});
