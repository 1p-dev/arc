import { describe, expect, it } from "vitest";

import {
  assessRcloneHeadroom,
  isGoOutOfMemory,
  parseRcloneJsonLogLine,
  RCLONE_GOMEMLIMIT_FRACTION,
  RCLONE_HEADROOM_MARGIN_BYTES,
  RCLONE_OOM_WRAPPER,
  rcloneCeilingBytes,
  rcloneMemoryGuardArgs,
  rcloneMemoryPlan,
  shouldFallBackToWalk,
} from "../../runtime/src/workspaces/rclone-child.js";
import { classifySyncError, MOUNT_LISTING_WALK } from "../../runtime/src/workspaces/mounts.js";
import { buildRcloneChildInvocation, buildRcloneTransferRequest } from "../../runtime/src/workspaces/sync.js";

/**
 * rclone runs as a child of the gateway now, inside the gateway's own memory
 * limit, so the rules that bound it are the feature. Each one is a plain
 * function for exactly that reason: the tier, the headroom, the log parse and
 * the fallback decision are the parts that must not drift, and none of them
 * needs a process to be exercised.
 *
 * The live watchdog -- a real child that outgrows its ceiling and is killed --
 * is in workspace-sync-child-ceiling.test.ts.
 */

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const CHILD_PATHS = {
  configPath: "/state/rclone/rclone.conf",
  cacheDir: "/state/rclone/.cache/rclone",
  bisyncWorkdir: "/state/rclone/.cache/rclone/bisync",
  home: "/state/rclone",
};

describe("ceiling tiers", () => {
  /**
   * The ceiling cannot be one number: 512 MB beside a gateway in a 2 GiB
   * container is affordable and in a 1 GiB container is the whole instance.
   * Operator ruling, 2026-09-13.
   */
  it.each([
    ["4 GiB container", 4 * GIB, 512 * MIB],
    ["exactly 2 GiB", 2 * GIB, 512 * MIB],
    ["1.5 GiB", 1536 * MIB, 256 * MIB],
    ["a hair above 1 GiB", 1 * GIB + 1, 256 * MIB],
    ["exactly 1 GiB", 1 * GIB, 128 * MIB],
    ["512 MiB", 512 * MIB, 128 * MIB],
  ])("gives %s a %d-byte ceiling", (_label, limit, expected) => {
    expect(rcloneCeilingBytes(limit)).toBe(expected);
  });

  /**
   * host.example.com and mai run under systemd with no container limit, and a developer's
   * laptop has no cgroup at all. There is no envelope to protect there, so the
   * top tier is the honest answer -- not the smallest, which would slow those
   * hosts down to guard a limit that does not exist.
   */
  it.each([[null], [undefined], [0], [Number.NaN]])("treats %s as the top tier", (limit) => {
    expect(rcloneCeilingBytes(limit as number | null | undefined)).toBe(512 * MIB);
  });

  it("hands Go a soft limit below the ceiling so the watchdog is the last resort", () => {
    const plan = rcloneMemoryPlan(2 * GIB);
    expect(plan.ceilingBytes).toBe(512 * MIB);
    expect(plan.goMemLimitBytes).toBe(Math.floor(512 * MIB * RCLONE_GOMEMLIMIT_FRACTION));
    expect(plan.goMemLimitBytes).toBeLessThan(plan.ceilingBytes);
  });
});

describe("headroom before a spawn", () => {
  it("allows the spawn when the container has the ceiling plus the margin free", () => {
    const assessment = assessRcloneHeadroom({
      limitBytes: 2 * GIB,
      currentBytes: 1 * GIB,
      ceilingBytes: 512 * MIB,
    });
    expect(assessment.ok).toBe(true);
    expect(assessment.requiredBytes).toBe(512 * MIB + RCLONE_HEADROOM_MARGIN_BYTES);
    expect(assessment.availableBytes).toBe(1 * GIB);
  });

  it("postpones with the numbers when it does not", () => {
    const assessment = assessRcloneHeadroom({
      limitBytes: 2 * GIB,
      currentBytes: 2 * GIB - 300 * MIB,
      ceilingBytes: 512 * MIB,
    });
    expect(assessment.ok).toBe(false);
    expect(assessment.availableBytes).toBe(300 * MIB);
    // The operator reading the mount must be able to see both sides of the
    // shortfall, not just "not enough memory".
    expect(assessment.message).toContain("640 MB");
    expect(assessment.message).toContain("300 MB");
    expect(assessment.message).toContain("2048 MB");
  });

  /**
   * No readable cgroup means no rule. Refusing to sync because /sys/fs/cgroup
   * said nothing would invent a fault out of ignorance on every host that is
   * not a container.
   */
  it("imposes no rule where the cgroup cannot be read", () => {
    expect(assessRcloneHeadroom({ limitBytes: null, currentBytes: null, ceilingBytes: 512 * MIB }).ok).toBe(true);
    expect(assessRcloneHeadroom({ limitBytes: 2 * GIB, currentBytes: null, ceilingBytes: 512 * MIB }).ok).toBe(true);
  });

  it("classifies a postponement as waiting, never as a failed sync", () => {
    const assessment = assessRcloneHeadroom({
      limitBytes: 1 * GIB,
      currentBytes: 1 * GIB - 32 * MIB,
      ceilingBytes: 128 * MIB,
    });
    const classified = classifySyncError(assessment.message);
    expect(classified?.kind).toBe("waiting_memory");
  });
});

describe("JSON log parsing", () => {
  it("reads a stats line", () => {
    const event = parseRcloneJsonLogLine(
      JSON.stringify({
        level: "info",
        msg: "stats",
        stats: { bytes: 4096, totalBytes: 8192, transfers: 2, checks: 10, speed: 1024 },
      }),
    );
    expect(event?.stats?.bytes).toBe(4096);
    expect(event?.stats?.transfers).toBe(2);
  });

  it("reads an error line", () => {
    const event = parseRcloneJsonLogLine(
      JSON.stringify({ level: "error", msg: "Failed to copy: permission denied", object: "notes.txt" }),
    );
    expect(event?.level).toBe("error");
    expect(event?.object).toBe("notes.txt");
  });

  /**
   * A Go panic or a wrapper's own message is not an event. Returning null keeps
   * it as raw text for the error, instead of silently dropping the one line
   * that explains the exit.
   */
  it.each([["fatal error: runtime: out of memory"], [""], ["{not json}"], ["[1,2,3]"]])(
    "returns null for %s",
    (line) => {
      expect(parseRcloneJsonLogLine(line)).toBeNull();
    },
  );

  it("recognises Go's own out-of-memory death", () => {
    expect(isGoOutOfMemory("fatal error: runtime: out of memory")).toBe(true);
    expect(isGoOutOfMemory("cannot allocate memory")).toBe(true);
    expect(isGoOutOfMemory("directory not found")).toBe(false);
    expect(isGoOutOfMemory(undefined)).toBe(false);
  });
});

describe("walk fallback", () => {
  /**
   * The mark is about the LISTING, which is the allocation that does not fit.
   * A run killed while transferring has a different problem, and dropping
   * fast-list there would slow the mount down for nothing.
   */
  it.each([
    ["a ceiling kill while listing", { killedForMemory: true, outOfMemory: false, phase: "listing" as const }, true],
    ["Go dying for memory while listing", { killedForMemory: false, outOfMemory: true, phase: "listing" as const }, true],
    [
      "a ceiling kill while transferring",
      { killedForMemory: true, outOfMemory: false, phase: "transferring" as const },
      false,
    ],
    ["an ordinary failure", { killedForMemory: false, outOfMemory: false, phase: "listing" as const }, false],
  ])("%s -> %s", (_label, outcome, expected) => {
    expect(shouldFallBackToWalk(outcome)).toBe(expected);
  });

  it("drops fast-list from a marked mount's child run and keeps it otherwise", () => {
    const marked = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      fastList: false,
      paths: CHILD_PATHS,
    });
    // A false switch is an ABSENT flag, not `--fast-list=false`: rclone's
    // recursive listing is opt-in and the option encoder drops false keys.
    expect(marked.args.some((arg) => arg.startsWith("--fast-list"))).toBe(false);

    const unmarked = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      fastList: true,
      paths: CHILD_PATHS,
    });
    expect(unmarked.args).toContain("--fast-list");
  });

  it("drops fast-list on the daemon path too, so the mark means the same thing either way", () => {
    const rc = buildRcloneTransferRequest({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      fastList: false,
    });
    expect((rc.payload._config as { UseListR?: boolean }).UseListR).toBe(false);

    const cli = buildRcloneTransferRequest({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: ":drive,token='x':Folder",
      memoryOnlyConfig: true,
      fastList: false,
    });
    expect((cli.payload.arg as string[]).some((arg) => arg.startsWith("--fast-list"))).toBe(false);
  });

  it("names the mark the mount record carries", () => {
    expect(MOUNT_LISTING_WALK).toBe("walk");
  });
});

describe("the child invocation", () => {
  it("carries the memory guards and the JSON log", () => {
    const { args } = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      paths: CHILD_PATHS,
    });
    expect(args[0]).toBe("bisync");
    for (const flag of rcloneMemoryGuardArgs()) {
      expect(args).toContain(flag);
    }
    expect(args).toContain("--use-json-log");
    expect(args).toContain(`--workdir=${CHILD_PATHS.bisyncWorkdir}`);
    expect(args).toContain(`--cache-dir=${CHILD_PATHS.cacheDir}`);
    // The named-remote path needs a config file; the configless Drive path must
    // never get one (a token that reaches rclone.conf outlives the process).
    expect(args).toContain(`--config=${CHILD_PATHS.configPath}`);
    expect(args.at(-2)).toBe("/workspace/Drive");
    expect(args.at(-1)).toBe("drive:Folder");
  });

  it("keeps the configless Drive remote configless", () => {
    const { args } = buildRcloneChildInvocation({
      direction: "push",
      localPath: "/workspace/Drive",
      remotePath: ":drive,token='x':Folder",
      memoryOnlyConfig: true,
      paths: CHILD_PATHS,
    });
    expect(args).toContain("--config=");
    expect(args).not.toContain(`--config=${CHILD_PATHS.configPath}`);
  });

  it("carries the same exclusions and the same caps as the rc job", () => {
    const { args } = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      paths: CHILD_PATHS,
    });
    for (const rule of [".git/**", ".git/", ".git"]) {
      expect(args).toContain(`--exclude=${rule}`);
    }
    expect(args).toContain("--transfers=2");
    expect(args).toContain("--checkers=4");
    expect(args).toContain("--list-cutoff=10000");
  });

  /**
   * --force bypasses bisync's mass-delete abort, so it rides ONLY with a
   * re-baseline, which deletes nothing anyway (#557). The child path must not
   * be the place that quietly loosens it.
   */
  it("sets --force only alongside --resync", () => {
    const resync = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      resync: true,
      memoryOnlyConfig: false,
      paths: CHILD_PATHS,
    });
    expect(resync.args).toContain("--resync");
    expect(resync.args).toContain("--force");

    const ordinary = buildRcloneChildInvocation({
      direction: "bisync",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      paths: CHILD_PATHS,
    });
    expect(ordinary.args).not.toContain("--force");
    expect(ordinary.args).not.toContain("--resync");
  });

  it("pulls in the direction the mount asked for", () => {
    const pull = buildRcloneChildInvocation({
      direction: "pull",
      localPath: "/workspace/Drive",
      remotePath: "drive:Folder",
      memoryOnlyConfig: false,
      paths: CHILD_PATHS,
    });
    expect(pull.args[0]).toBe("sync");
    expect(pull.args.at(-2)).toBe("drive:Folder");
    expect(pull.args.at(-1)).toBe("/workspace/Drive");
  });
});

describe("the oom_score_adj wrapper", () => {
  /**
   * The third hold: if the container hits its limit anyway, the kernel must
   * take rclone and not the gateway. Raising one's own score is always allowed;
   * a kernel without the file must not fail the sync, hence the `|| true`. The
   * `exec` matters just as much -- it makes the pid we watch and kill rclone
   * itself rather than a shell holding it.
   */
  it("raises the score, survives a kernel without the file, and execs", () => {
    expect(RCLONE_OOM_WRAPPER).toContain("echo 1000 > /proc/self/oom_score_adj");
    expect(RCLONE_OOM_WRAPPER).toContain("|| true");
    expect(RCLONE_OOM_WRAPPER).toContain('exec "$0" "$@"');
  });
});
