import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endTaggedProcesses, findTaggedProcesses } from "./session-processes.js";

const roots: string[] = [];

/** A fake /proc: pid -> [parent, environment]. */
function fakeProc(table: Record<number, [number, string[]]>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-fake-proc-"));
  roots.push(root);
  for (const [pid, [parent, env]] of Object.entries(table)) {
    fs.mkdirSync(path.join(root, pid));
    fs.writeFileSync(path.join(root, pid, "stat"), `${pid} (claude code) S ${parent} 1 1 0`);
    fs.writeFileSync(path.join(root, pid, "environ"), `${env.join("\0")}\0`);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const TAG = { name: "PLAYER_ONE_HARNESS_SESSION", value: "aaa" };

describe("one session's processes under a shared adapter", () => {
  // adapter 10; session aaa's CLI 11 with its command 12 (in a session of its own, still a child);
  // sibling session bbb's CLI 21 with its command 22.
  const table: Record<number, [number, string[]]> = {
    11: [10, ["PATH=/bin", "PLAYER_ONE_HARNESS_SESSION=aaa"]],
    12: [11, ["PLAYER_ONE_HARNESS_SESSION=aaa"]],
    21: [10, ["PLAYER_ONE_HARNESS_SESSION=bbb"]],
    22: [21, ["PLAYER_ONE_HARNESS_SESSION=bbb"]],
    30: [10, ["PLAYER_ONE_HARNESS_SESSION=aaab"]],
  };
  const deps = (procRoot: string) => ({ procRoot, platform: "linux" as const, listTree: () => [12, 11, 22, 21, 30] });

  it("finds the session's top process, and no sibling's, nor one whose tag only starts the same", () => {
    expect(findTaggedProcesses({ rootPid: 10, tag: TAG, deps: deps(fakeProc(table)) })).toEqual([11]);
  });

  it("ends only the session's tree", async () => {
    const endTree = vi.fn(async (pid: number) => [pid, pid + 1]);
    const ended = await endTaggedProcesses({
      rootPid: 10,
      tag: TAG,
      graceMs: 10,
      deps: { ...deps(fakeProc(table)), endTree },
    });
    expect(endTree).toHaveBeenCalledTimes(1);
    expect(endTree).toHaveBeenCalledWith(11, { graceMs: 10 });
    expect(ended).toBe(2);
  });

  it("ends nothing off Linux, where the processes cannot be told apart", () => {
    expect(
      findTaggedProcesses({ rootPid: 10, tag: TAG, deps: { ...deps(fakeProc(table)), platform: "darwin" } }),
    ).toEqual([]);
  });
});
