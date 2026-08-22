import { describe, expect, it } from "vitest";
import { assessMountMirror } from "../../plugin/src/tools/workspace-mounts.js";

// #492. A two-way mount only propagates deletions once it has a baseline. The
// first bisync of a pair legitimately runs `--resync`, and rclone's --resync
// does NOT delete: it makes both sides "a matching superset", copying files
// unique to either side to the other (rclone.org/bisync). So a pair whose pass
// outcome is never confirmed -- recorded `unknown` after a gateway restart or a
// poll past rclone's job-expiry window -- never baselines, re-baselines on every
// pass, and is additive for ever: deletions come back, every pass reports
// success, and the folder only grows. This is the signal that says so.

const bisync = (recentPasses: Array<{ status: "running" | "done" | "failed" | "unknown"; resync?: boolean }>) =>
  assessMountMirror({ direction: "bisync", recentPasses });

describe("assessMountMirror (#492)", () => {
  it("warns when every settled pass re-baselined, because deletions cannot have propagated", () => {
    const warning = bisync([
      { status: "unknown", resync: true },
      { status: "unknown", resync: true },
      { status: "unknown", resync: true },
    ]);
    expect(warning).toMatchObject({ kind: "never_baselined", resyncPasses: 3 });
    // The sentence has to answer the question the customer actually asks.
    expect(warning?.message).toContain("deletes nothing");
    expect(warning?.message).toContain("keep coming back");
    expect(warning?.message).toContain("Nothing is lost");
  });

  it("stays silent once one ordinary pass has succeeded, however many re-baselines came first", () => {
    // The pair is baselined; from here bisync propagates deletions normally.
    expect(bisync([
      { status: "done", resync: false },
      { status: "unknown", resync: true },
      { status: "unknown", resync: true },
    ])).toBeNull();
  });

  it("does not warn on the legitimate first re-baseline of a new pair", () => {
    expect(bisync([{ status: "done", resync: true }])).toBeNull();
    expect(bisync([{ status: "unknown", resync: true }])).toBeNull();
  });

  it("ignores a pass still running: an unsettled pass is not evidence either way", () => {
    expect(bisync([
      { status: "running", resync: true },
      { status: "unknown", resync: true },
    ])).toBeNull();
    expect(bisync([
      { status: "running", resync: true },
      { status: "unknown", resync: true },
      { status: "unknown", resync: true },
    ])).toMatchObject({ kind: "never_baselined", resyncPasses: 2 });
  });

  it("says nothing about a one-way mount, which has no baseline and no two-way deletion to lose", () => {
    const passes = [
      { status: "unknown" as const, resync: true },
      { status: "unknown" as const, resync: true },
    ];
    expect(assessMountMirror({ direction: "push", recentPasses: passes })).toBeNull();
    expect(assessMountMirror({ direction: "pull", recentPasses: passes })).toBeNull();
  });

  it("does not warn about failures that never re-baselined", () => {
    // A folder failing for some other reason (auth, network) is a different
    // problem with its own errorKind; it is not a silently growing mirror.
    expect(bisync([
      { status: "failed", resync: false },
      { status: "failed", resync: false },
      { status: "failed", resync: false },
    ])).toBeNull();
  });
});
