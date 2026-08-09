import { describe, expect, it } from "vitest";
import {
  isInsideDirectory,
  reapOrphanedBrowserProcesses,
  selectOwnedBrowserProcesses,
  type BrowserProcessEntry,
} from "./chrome-mcp-orphans.js";

const MANAGED = "/home/node/.openclaw/browser";

function proc(pid: number, ...cmdline: string[]): BrowserProcessEntry {
  return { pid, cmdline };
}

/** Shaped like the real orphan set: an MCP server plus its Chromium tree. */
const ORPHANS: BrowserProcessEntry[] = [
  proc(
    900,
    "node",
    "chrome-devtools-mcp",
    "--experimental-page-id-routing",
    "--userDataDir",
    `${MANAGED}/default/user-data`,
  ),
  proc(901, "chrome", `--user-data-dir=${MANAGED}/default/user-data`, "--type=renderer"),
  proc(902, "chrome", "--user-data-dir", `${MANAGED}/default/user-data`, "--type=gpu-process"),
];

describe("browser orphan ownership", () => {
  it("reaps our own chrome-mcp tree", () => {
    const { reap } = selectOwnedBrowserProcesses({ processes: ORPHANS, managedRoot: MANAGED });

    expect(reap).toEqual([900, 901, 902]);
  });

  it("never touches a browser the user launched themselves", () => {
    const foreign = [
      proc(100, "chrome", "--user-data-dir=/home/node/.config/google-chrome"),
      proc(101, "chromium"),
      proc(102, "node", "chrome-devtools-mcp", "--userDataDir", "/tmp/somebody-elses"),
    ];

    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: foreign,
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
    expect(declined.map((d) => d.pid)).toEqual([100, 101, 102]);
    // A process with no data directory cannot prove ownership, so it survives.
    expect(declined.find((d) => d.pid === 101)?.reason).toContain("no user-data directory");
  });

  it("spares the processes backing a live session", () => {
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: ORPHANS,
      managedRoot: MANAGED,
      excludePids: [900],
    });

    expect(reap).toEqual([901, 902]);
    expect(declined.find((d) => d.pid === 900)?.reason).toContain("live session");
  });

  it("spares a live MCP server's Chromium children via their shared data directory", () => {
    // In-process gateway restart: the MCP server (pid 900) is known live, but
    // its Chromium children carry different pids. The shared user-data dir is
    // what must protect them.
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: ORPHANS,
      managedRoot: MANAGED,
      excludePids: [900],
      excludeUserDataDirs: [`${MANAGED}/default/user-data`],
    });

    expect(reap).toEqual([]);
    expect(declined).toHaveLength(3);
    for (const entry of declined) {
      expect(entry.reason).toContain("live session");
    }
  });

  it("never signals itself or init", () => {
    const { reap } = selectOwnedBrowserProcesses({
      processes: [
        proc(1, "chrome", `--user-data-dir=${MANAGED}/default/user-data`),
        proc(4242, "chrome", `--user-data-dir=${MANAGED}/default/user-data`),
      ],
      managedRoot: MANAGED,
      selfPid: 4242,
    });

    expect(reap).toEqual([]);
  });

  it("ignores non-browser processes even inside the managed root", () => {
    const { reap } = selectOwnedBrowserProcesses({
      processes: [proc(500, "rclone", "--user-data-dir", `${MANAGED}/default/user-data`)],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
  });
});

describe("managed directory containment", () => {
  it("rejects a sibling whose name merely starts with the root", () => {
    expect(isInsideDirectory(MANAGED, `${MANAGED}-scratch/user-data`)).toBe(false);
    expect(isInsideDirectory(MANAGED, `${MANAGED}/default/user-data`)).toBe(true);
  });

  it("rejects an escape through the parent", () => {
    expect(isInsideDirectory(MANAGED, `${MANAGED}/../../etc`)).toBe(false);
  });
});

describe("reaping", () => {
  it("escalates from SIGTERM to SIGKILL", async () => {
    const sent: Array<[number, string]> = [];

    const result = await reapOrphanedBrowserProcesses({
      managedRoot: MANAGED,
      processes: ORPHANS,
      killGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => sent.push([pid, sig]),
    });

    expect(result.reaped).toEqual([900, 901, 902]);
    expect(sent.filter(([, sig]) => sig === "SIGTERM").map(([pid]) => pid)).toEqual([
      900, 901, 902,
    ]);
    expect(sent.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid)).toEqual([
      900, 901, 902,
    ]);
  });

  it("treats a process that exits mid-reap as success", async () => {
    const result = await reapOrphanedBrowserProcesses({
      managedRoot: MANAGED,
      processes: ORPHANS,
      killGraceMs: 0,
      wait: async () => {},
      signal: () => {
        throw new Error("ESRCH");
      },
    });

    expect(result.reaped).toEqual([900, 901, 902]);
  });

  it("signals nothing when there is nothing of ours to reap", async () => {
    let calls = 0;

    const result = await reapOrphanedBrowserProcesses({
      managedRoot: MANAGED,
      processes: [proc(100, "chrome", "--user-data-dir=/home/node/.config/google-chrome")],
      wait: async () => {},
      signal: () => {
        calls += 1;
      },
    });

    expect(result.reaped).toEqual([]);
    expect(calls).toBe(0);
  });
});
