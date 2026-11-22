import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endTaggedProcesses, findTaggedProcesses, processIsSessions } from "./session-processes.js";

const roots: string[] = [];

/** The fake machine's boot, in epoch seconds (`/proc/stat`'s `btime`). */
const BOOT_SECONDS = 1_800_000_000;

/** A fake /proc: pid -> [parent, environment, start in seconds after boot]. */
function fakeProc(table: Record<number, [number, string[], number?]>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-fake-proc-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "stat"), `cpu 1 2 3\nbtime ${BOOT_SECONDS}\nprocesses 9\n`);
  for (const [pid, [parent, env, startSeconds = 0]] of Object.entries(table)) {
    fs.mkdirSync(path.join(root, pid));
    // Field 22, the start time in clock ticks (100 a second), after 17 fields that follow the parent.
    fs.writeFileSync(
      path.join(root, pid, "stat"),
      `${pid} (claude code) S ${parent} ${"0 ".repeat(17)}${startSeconds * 100} 0`,
    );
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

/**
 * Which session a peer's process belongs to, by its place in a session's process tree, never by the tag in its own
 * environment, which any process can set (security review of lane J, M1).
 */
describe("whether a process is one of a session's own", () => {
  // adapter 10 serves sessions aaa (CLI 11, command 12) and bbb (CLI 21); 23 is a command of bbb's that set aaa's tag
  // for itself; 4242 claims aaa's tag and is no child of the adapter at all.
  const tree: Record<number, [number, string[], number?]> = {
    11: [10, ["PLAYER_ONE_HARNESS_SESSION=aaa"], 100],
    12: [11, ["PLAYER_ONE_HARNESS_SESSION=aaa"], 200],
    21: [10, ["PLAYER_ONE_HARNESS_SESSION=bbb"], 100],
    23: [21, ["PLAYER_ONE_HARNESS_SESSION=aaa"], 300],
    31: [10, ["PATH=/bin"], 100],
    4242: [1, ["PLAYER_ONE_HARNESS_SESSION=aaa"], 300],
  };
  const is = (pid: number, extra: { wholeTree?: boolean; startedBy?: number; tag?: string } = {}) =>
    processIsSessions({
      rootPid: 10,
      pid,
      tag: { name: TAG.name, value: extra.tag ?? "aaa" },
      wholeTree: extra.wholeTree ?? false,
      ...(extra.startedBy !== undefined ? { startedBy: extra.startedBy } : {}),
      deps: { procRoot: fakeProc(tree), platform: "linux" },
    });

  it("is the session's for its CLI and anything below it, under an adapter that serves many", () => {
    expect(is(11)).toBe(true);
    expect(is(12)).toBe(true);
    expect(is(21)).toBe(false);
    expect(is(21, { tag: "bbb" })).toBe(true);
  });

  it("names no session for a process that only claims its tag", () => {
    // Not under the adapter at all.
    expect(is(4242)).toBe(false);
    // A command of another session that set this session's tag is still its own session's.
    expect(is(23)).toBe(false);
    expect(is(23, { tag: "bbb" })).toBe(true);
    // Under the adapter with no session's tag, or the adapter itself, which serves many.
    expect(is(31)).toBe(false);
    expect(is(10)).toBe(false);
  });

  it("takes the whole tree under an adapter of the session's own", () => {
    expect(is(31, { wholeTree: true })).toBe(true);
    expect(is(10, { wholeTree: true })).toBe(true);
    expect(is(4242, { wholeTree: true })).toBe(false);
  });

  it("is not the sender for a process that started after the turn began, its pid since reused", () => {
    const turnBegan = (BOOT_SECONDS + 250) * 1000;
    expect(is(12, { startedBy: turnBegan })).toBe(true);
    expect(is(23, { tag: "bbb", startedBy: turnBegan })).toBe(false);
  });

  it("is never one off Linux, where the processes cannot be told apart", () => {
    expect(
      processIsSessions({
        rootPid: 10,
        pid: 11,
        tag: { name: TAG.name, value: "aaa" },
        wholeTree: false,
        deps: { procRoot: fakeProc(tree), platform: "darwin" },
      }),
    ).toBe(false);
  });
});
