import { describe, expect, it } from "vitest";
import {
  isInsideDirectory,
  reapOrphanedBrowserProcesses,
  selectOwnedBrowserProcesses,
  terminateOwnedBrowserProcesses,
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

  it("reaps Snap Chromium and MCP processes whose proc argv is one packed string", () => {
    const userDataDir = `${MANAGED}/snap-profile/user-data`;
    const packed = [
      proc(
        910,
        `/snap/chromium/current/usr/lib/chromium-browser/chrome --headless=new --user-data-dir=${userDataDir} about:blank`,
      ),
      proc(
        911,
        `/snap/chromium/current/usr/lib/chromium-browser/chrome --type=renderer --user-data-dir="${userDataDir}"`,
      ),
      proc(912, `npm exec chrome-devtools-mcp@latest --autoConnect --userDataDir ${userDataDir}`),
    ];

    const { reap } = selectOwnedBrowserProcesses({
      processes: packed,
      managedRoot: MANAGED,
      includeUserDataDirs: [userDataDir],
    });

    expect(reap).toEqual([910, 911, 912]);
  });

  it("does not use packed fallbacks for ordinary multi-argument argv", () => {
    const userDataDir = `${MANAGED}/bait-profile/user-data`;
    const bait = [
      proc(913, "chrome", `launcher --user-data-dir=${userDataDir}`),
      proc(914, "node", `chrome-devtools-mcp --userDataDir ${userDataDir}`),
      proc(915, "chrome --headless=new", `--user-data-dir=${userDataDir}`),
    ];

    const { reap } = selectOwnedBrowserProcesses({ processes: bait, managedRoot: MANAGED });

    expect(reap).toEqual([]);
  });

  it("declines a packed browser whose data directory is outside the managed root", () => {
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(916, "/snap/chromium/current/chrome --user-data-dir=/tmp/foreign-profile")],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
    expect(declined).toEqual([
      { pid: 916, reason: "user-data directory is outside Easy's browser root" },
    ]);
  });

  it("spares a packed browser backing a live data directory", () => {
    const userDataDir = `${MANAGED}/live-packed/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(917, `chrome --headless=new --user-data-dir=${userDataDir}`)],
      managedRoot: MANAGED,
      excludeUserDataDirs: [userDataDir],
    });

    expect(reap).toEqual([]);
    expect(declined).toEqual([{ pid: 917, reason: "backs a live session" }]);
  });

  it("declines conflicting duplicate flags in normal and packed argv", () => {
    const first = `${MANAGED}/first/user-data`;
    const second = `${MANAGED}/second/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [
        proc(918, "chrome", `--user-data-dir=${first}`, `--userDataDir=${second}`),
        proc(919, `chrome --user-data-dir=${first} --userDataDir=${second}`),
      ],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
    expect(declined).toEqual([
      { pid: 918, reason: "no user-data directory to prove ownership" },
      { pid: 919, reason: "no user-data directory to prove ownership" },
    ]);
  });

  it("accepts identical duplicate flags in normal and packed argv", () => {
    const userDataDir = `${MANAGED}/duplicate/user-data`;
    const { reap } = selectOwnedBrowserProcesses({
      processes: [
        proc(920, "chrome", `--user-data-dir=${userDataDir}`, `--userDataDir=${userDataDir}`),
        proc(921, `chrome --user-data-dir=${userDataDir} --userDataDir='${userDataDir}'`),
      ],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([920, 921]);
  });

  it("declines a quoted packed value with a non-token suffix", () => {
    const userDataDir = `${MANAGED}/quoted/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(922, `chrome --user-data-dir="${userDataDir}"suffix`)],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
    expect(declined).toEqual([{ pid: 922, reason: "no user-data directory to prove ownership" }]);
  });

  it("declines packed flags with whitespace around the equals sign", () => {
    const userDataDir = `${MANAGED}/spaced-equals/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [
        proc(923, `chrome --user-data-dir =${userDataDir}`),
        proc(924, `chrome --userDataDir= ${userDataDir}`),
      ],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
    expect(declined.map(({ pid }) => pid)).toEqual([923, 924]);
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
      processes: [
        proc(500, "rclone", "--user-data-dir", `${MANAGED}/default/user-data`),
        proc(501, "node", "helper.js", "--user-data-dir", `${MANAGED}/chrome-live/user-data`),
        proc(502, `rclone --user-data-dir=${MANAGED}/default/user-data`),
      ],
      managedRoot: MANAGED,
    });

    expect(reap).toEqual([]);
  });

  it("targets one exact managed user-data directory", () => {
    const sibling = proc(903, "chrome", `--user-data-dir=${MANAGED}/another-profile/user-data`);
    const { reap } = selectOwnedBrowserProcesses({
      processes: [...ORPHANS, sibling],
      managedRoot: MANAGED,
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
    });

    expect(reap).toEqual([900, 901, 902]);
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
    const live = new Map(ORPHANS.map((entry) => [entry.pid, entry]));

    const result = await reapOrphanedBrowserProcesses({
      managedRoot: MANAGED,
      readProcesses: () => [...live.values()],
      killGraceMs: 0,
      verifyGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => {
        sent.push([pid, sig]);
        if (sig === "SIGKILL") {
          live.delete(pid);
        }
      },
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
    let firstScan = true;
    const result = await reapOrphanedBrowserProcesses({
      managedRoot: MANAGED,
      readProcesses: () => {
        if (firstScan) {
          firstScan = false;
          return ORPHANS;
        }
        return [];
      },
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

  it("rescans before escalation and kills only ownership-proved survivors", async () => {
    const live = new Map(ORPHANS.map((entry) => [entry.pid, entry]));
    const sent: Array<[number, string]> = [];
    const result = await terminateOwnedBrowserProcesses({
      managedRoot: MANAGED,
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      readProcesses: () => [...live.values()],
      killGraceMs: 0,
      verifyGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => {
        sent.push([pid, sig]);
        if (sig === "SIGTERM" && pid === 900) {
          live.delete(pid);
        }
        if (sig === "SIGKILL") {
          live.delete(pid);
        }
      },
    });

    expect(sent.filter(([, sig]) => sig === "SIGTERM").map(([pid]) => pid)).toEqual([
      900, 901, 902,
    ]);
    expect(sent.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid)).toEqual([901, 902]);
    expect(result.terminated).toEqual([900, 901, 902]);
    expect(result.remaining).toEqual([]);
  });

  it("does not SIGKILL a pid reused by an unrelated process", async () => {
    let scan = 0;
    const sent: Array<[number, string]> = [];
    const result = await terminateOwnedBrowserProcesses({
      managedRoot: MANAGED,
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      readProcesses: () => {
        scan += 1;
        return scan === 1
          ? [ORPHANS[0]!]
          : [proc(900, "chrome", "--user-data-dir=/home/node/.config/google-chrome")];
      },
      killGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => sent.push([pid, sig]),
    });

    expect(sent).toEqual([[900, "SIGTERM"]]);
    expect(result.remaining).toEqual([]);
  });

  it("does not SIGKILL a replacement browser that starts in the same directory", async () => {
    let scan = 0;
    const sent: Array<[number, string]> = [];
    const result = await terminateOwnedBrowserProcesses({
      managedRoot: MANAGED,
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      readProcesses: () => {
        scan += 1;
        return scan === 1
          ? [proc(900, "chrome", `--user-data-dir=${MANAGED}/default/user-data`)]
          : [proc(999, "chrome", `--user-data-dir=${MANAGED}/default/user-data`)];
      },
      killGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => sent.push([pid, sig]),
    });

    expect(sent).toEqual([[900, "SIGTERM"]]);
    expect(result.terminated).toEqual([900]);
    expect(result.remaining).toEqual([]);
  });

  it("does not SIGKILL a reused pid with a different Linux start time", async () => {
    let scan = 0;
    const sent: Array<[number, string]> = [];
    const cmdline = ["chrome", `--user-data-dir=${MANAGED}/default/user-data`];
    const result = await terminateOwnedBrowserProcesses({
      managedRoot: MANAGED,
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      readProcesses: () => {
        scan += 1;
        return [{ pid: 900, cmdline, startTimeTicks: scan === 1 ? "100" : "200" }];
      },
      killGraceMs: 0,
      wait: async () => {},
      signal: (pid, sig) => sent.push([pid, sig]),
    });

    expect(sent).toEqual([[900, "SIGTERM"]]);
    expect(result.terminated).toEqual([900]);
    expect(result.remaining).toEqual([]);
  });

  it("reports ownership-proved processes that survive SIGKILL", async () => {
    const result = await terminateOwnedBrowserProcesses({
      managedRoot: MANAGED,
      processes: ORPHANS,
      killGraceMs: 0,
      verifyGraceMs: 0,
      wait: async () => {},
      signal: () => {},
    });

    expect(result.remaining).toEqual([900, 901, 902]);
    expect(result.terminated).toEqual([]);
  });
});
