import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isInsideDirectory,
  readBrowserProcessSnapshot,
  reapOrphanedBrowserProcesses,
  selectBrowserProcessDescendants,
  selectOwnedBrowserProcesses,
  terminateOwnedBrowserProcesses,
  type BrowserProcessEntry,
} from "./chrome-mcp-orphans.js";

const MANAGED = "/home/node/.1p/browser";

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
  it("counts only browser descendants of the exact visual-container process identity", () => {
    const containerProfileDir = "/home/sandbox/.chrome";
    const processes: BrowserProcessEntry[] = [
      { pid: 600, parentPid: 1, startTimeTicks: "1000", cmdline: ["/usr/bin/tini", "--"] },
      {
        pid: 601,
        parentPid: 600,
        startTimeTicks: "1010",
        cmdline: ["chrome", `--user-data-dir=${containerProfileDir}`],
      },
      {
        pid: 602,
        parentPid: 601,
        startTimeTicks: "1020",
        cmdline: ["chrome", "--type=renderer"],
      },
      { pid: 603, parentPid: 600, cmdline: ["unrelated-helper"] },
      { pid: 700, parentPid: 1, startTimeTicks: "2000", cmdline: ["/usr/bin/tini", "--"] },
      {
        pid: 701,
        parentPid: 700,
        startTimeTicks: "2010",
        cmdline: ["chrome", `--user-data-dir=${containerProfileDir}`],
      },
    ];

    expect(
      selectBrowserProcessDescendants({
        processes,
        rootPid: 600,
        rootStartTimeTicks: "1000",
        selfPid: 1,
      }),
    ).toEqual([601, 602]);
    expect(
      selectBrowserProcessDescendants({
        processes,
        rootPid: 600,
        rootStartTimeTicks: "stale-identity",
        selfPid: 1,
      }),
    ).toEqual([]);
    expect(selectOwnedBrowserProcesses({ processes, managedRoots: [MANAGED], selfPid: 1 }).reap).toEqual([]);
  });

  it("reaps our own chrome-mcp tree", () => {
    const { reap } = selectOwnedBrowserProcesses({ processes: ORPHANS, managedRoots: [MANAGED], selfPid: 1 });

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
      managedRoots: [MANAGED],
      includeUserDataDirs: [userDataDir],
      selfPid: 1,
    });

    expect(reap).toEqual([910, 911, 912]);
  });

  it("recognizes bundled Chrome Headless Shell without weakening directory ownership", () => {
    const ownedDir = `${MANAGED}/headless-shell/user-data`;
    const processes = [
      proc(925, "/opt/chrome-headless-shell/chrome-headless-shell", `--user-data-dir=${ownedDir}`),
      proc(926, "/opt/chrome-headless-shell/chrome-headless-shell", "--user-data-dir=/tmp/personal-headless-shell"),
    ];

    const { reap, declined } = selectOwnedBrowserProcesses({
      processes,
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([925]);
    expect(declined).toEqual([{ pid: 926, reason: "user-data directory is outside Player One's browser root" }]);
  });

  it("recognizes Playwright arm64 headless_shell without weakening directory ownership", () => {
    const ownedDir = `${MANAGED}/headless-shell/user-data`;
    const arm64Shell = "/home/node/.cache/ms-playwright/chromium_headless_shell-1228/chrome-linux/headless_shell";
    const processes = [
      proc(927, arm64Shell, `--user-data-dir=${ownedDir}`),
      proc(928, arm64Shell, "--user-data-dir=/tmp/personal-headless-shell"),
    ];

    const { reap, declined } = selectOwnedBrowserProcesses({
      processes,
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([927]);
    expect(declined).toEqual([{ pid: 928, reason: "user-data directory is outside Player One's browser root" }]);
  });

  it("inherits managed ownership through Chrome's live process tree", () => {
    const ownedDir = `${MANAGED}/headless-shell/user-data`;
    const externalDir = "/tmp/personal-headless-shell";
    const processes: BrowserProcessEntry[] = [
      {
        pid: 930,
        parentPid: 10,
        cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", `--user-data-dir=${ownedDir}`],
      },
      {
        pid: 931,
        parentPid: 930,
        cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", "--type=zygote"],
      },
      {
        pid: 932,
        parentPid: 931,
        cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", "--type=renderer"],
      },
      {
        pid: 933,
        parentPid: 930,
        cmdline: ["/opt/chrome-headless-shell/chrome_crashpad_handler", "--monitor-self"],
      },
      {
        pid: 940,
        parentPid: 10,
        cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", `--user-data-dir=${externalDir}`],
      },
      {
        pid: 941,
        parentPid: 940,
        cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", "--type=renderer"],
      },
    ];

    const { reap, declined } = selectOwnedBrowserProcesses({
      processes,
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([930, 931, 932, 933]);
    expect(declined).toEqual([
      { pid: 940, reason: "user-data directory is outside Player One's browser root" },
      { pid: 941, reason: "user-data directory is outside Player One's browser root" },
    ]);
  });

  it("does not use packed fallbacks for ordinary multi-argument argv", () => {
    const userDataDir = `${MANAGED}/bait-profile/user-data`;
    const bait = [
      proc(913, "chrome", `launcher --user-data-dir=${userDataDir}`),
      proc(914, "node", `chrome-devtools-mcp --userDataDir ${userDataDir}`),
      proc(915, "chrome --headless=new", `--user-data-dir=${userDataDir}`),
    ];

    const { reap } = selectOwnedBrowserProcesses({ processes: bait, managedRoots: [MANAGED], selfPid: 1 });

    expect(reap).toEqual([]);
  });

  it("declines a packed browser whose data directory is outside the managed root", () => {
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(916, "/snap/chromium/current/chrome --user-data-dir=/tmp/foreign-profile")],
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([]);
    expect(declined).toEqual([{ pid: 916, reason: "user-data directory is outside Player One's browser root" }]);
  });

  it("spares a packed browser backing a live data directory", () => {
    const userDataDir = `${MANAGED}/live-packed/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(917, `chrome --headless=new --user-data-dir=${userDataDir}`)],
      managedRoots: [MANAGED],
      excludeUserDataDirs: [userDataDir],
      selfPid: 1,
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
      managedRoots: [MANAGED],
      selfPid: 1,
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
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([920, 921]);
  });

  it("declines a quoted packed value with a non-token suffix", () => {
    const userDataDir = `${MANAGED}/quoted/user-data`;
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: [proc(922, `chrome --user-data-dir="${userDataDir}"suffix`)],
      managedRoots: [MANAGED],
      selfPid: 1,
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
      managedRoots: [MANAGED],
      selfPid: 1,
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
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([]);
    expect(declined.map((d) => d.pid)).toEqual([100, 101, 102]);
    // A process with no data directory cannot prove ownership, so it survives.
    expect(declined.find((d) => d.pid === 101)?.reason).toContain("no user-data directory");
  });

  it("spares the processes backing a live session", () => {
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: ORPHANS,
      managedRoots: [MANAGED],
      excludePids: [900],
      selfPid: 1,
    });

    expect(reap).toEqual([901, 902]);
    expect(declined.find((d) => d.pid === 900)?.reason).toContain("live session");
  });

  it("spares a live MCP server's Chromium children via their shared data directory", () => {
    // In-process runtime restart: the MCP server (pid 900) is known live, but
    // its Chromium children carry different pids. The shared user-data dir is
    // what must protect them.
    const { reap, declined } = selectOwnedBrowserProcesses({
      processes: ORPHANS,
      managedRoots: [MANAGED],
      excludePids: [900],
      excludeUserDataDirs: [`${MANAGED}/default/user-data`],
      selfPid: 1,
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
      managedRoots: [MANAGED],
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
      managedRoots: [MANAGED],
      selfPid: 1,
    });

    expect(reap).toEqual([]);
  });

  it("targets one exact managed user-data directory", () => {
    const sibling = proc(903, "chrome", `--user-data-dir=${MANAGED}/another-profile/user-data`);
    const { reap } = selectOwnedBrowserProcesses({
      processes: [...ORPHANS, sibling],
      managedRoots: [MANAGED],
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      selfPid: 1,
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

describe("browser process inventory", () => {
  it.skipIf(process.platform !== "linux")("reads RssAnon as private bytes", () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-proc-"));
    const pidDir = path.join(procRoot, "321");
    try {
      fs.mkdirSync(pidDir);
      fs.writeFileSync(path.join(pidDir, "cmdline"), `chromium\0--user-data-dir=${MANAGED}/default/user-data\0`);
      fs.writeFileSync(
        path.join(pidDir, "stat"),
        `321 (chromium worker) ${["S", "1", ...Array(17).fill("0"), "987654"].join(" ")}\n`,
      );
      fs.writeFileSync(path.join(pidDir, "status"), "Name:\tchromium\nRssAnon:\t1234 kB\n");

      expect(readBrowserProcessSnapshot(procRoot)).toEqual({
        available: true,
        processes: [
          {
            pid: 321,
            parentPid: 1,
            cmdline: ["chromium", `--user-data-dir=${MANAGED}/default/user-data`],
            startTimeTicks: "987654",
            rssAnonBytes: 1234 * 1024,
          },
        ],
      });
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it("distinguishes an unavailable process inventory from an empty one", () => {
    const missingProcRoot = path.join(os.tmpdir(), `player-one-missing-proc-${process.pid}-${Date.now()}`);

    expect(readBrowserProcessSnapshot(missingProcRoot)).toEqual({
      available: false,
      processes: [],
    });
  });
});

describe("reaping", () => {
  // terminateOwnedBrowserProcesses/reapOrphanedBrowserProcesses do not take selfPid
  // and delegate to selectOwnedBrowserProcesses with process.pid as default.
  let originalPidDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalPidDescriptor = Object.getOwnPropertyDescriptor(process, "pid");
    Object.defineProperty(process, "pid", {
      value: 1,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalPidDescriptor) {
      Object.defineProperty(process, "pid", originalPidDescriptor);
    }
  });

  it("escalates from SIGTERM to SIGKILL", async () => {
    const sent: Array<[number, string]> = [];
    const live = new Map(ORPHANS.map((entry) => [entry.pid, entry]));

    const result = await reapOrphanedBrowserProcesses({
      managedRoots: [MANAGED],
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
    expect(sent.filter(([, sig]) => sig === "SIGTERM").map(([pid]) => pid)).toEqual([900, 901, 902]);
    expect(sent.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid)).toEqual([900, 901, 902]);
  });

  it("treats a process that exits mid-reap as success", async () => {
    let firstScan = true;
    const result = await reapOrphanedBrowserProcesses({
      managedRoots: [MANAGED],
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
      managedRoots: [MANAGED],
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
      managedRoots: [MANAGED],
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

    expect(sent.filter(([, sig]) => sig === "SIGTERM").map(([pid]) => pid)).toEqual([900, 901, 902]);
    expect(sent.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid)).toEqual([901, 902]);
    expect(result.terminated).toEqual([900, 901, 902]);
    expect(result.remaining).toEqual([]);
  });

  it("does not SIGKILL a pid reused by an unrelated process", async () => {
    let scan = 0;
    const sent: Array<[number, string]> = [];
    const result = await terminateOwnedBrowserProcesses({
      managedRoots: [MANAGED],
      includeUserDataDirs: [`${MANAGED}/default/user-data`],
      readProcesses: () => {
        scan += 1;
        return scan === 1 ? [ORPHANS[0]] : [proc(900, "chrome", "--user-data-dir=/home/node/.config/google-chrome")];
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
      managedRoots: [MANAGED],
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
      managedRoots: [MANAGED],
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
      managedRoots: [MANAGED],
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
