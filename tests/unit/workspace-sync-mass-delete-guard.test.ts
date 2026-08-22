import { describe, expect, it } from "vitest";
import { buildRcloneTransferRequest } from "../../plugin/src/tools/workspace-sync.js";
import { classifySyncError, syncErrorNeedsResync } from "../../plugin/src/tools/workspace-mounts.js";

// #557. rclone's bisync refuses to run when more than `--max-delete` percent of
// files have gone from one side (default 50%), "without making any changes" --
// the one guard between a stale baseline and an emptied customer folder. We
// passed `--force` on EVERY bisync, which is the documented way to bypass that
// check, since the original feature commit and with no recorded reason.
//
// The guard now stands on ordinary passes. `--force` is kept only for the
// re-baseline pass, which deletes nothing, so nothing it was silently buying on
// that path is lost.

const bisync = (resync: boolean, memoryOnlyConfig: boolean) =>
  buildRcloneTransferRequest({
    direction: "bisync",
    localPath: "/workspace/knowledge",
    remotePath: "drive:Knowledge",
    resync,
    memoryOnlyConfig,
  });

/** The CLI path passes flags as an argv array; the rc path as a payload object. */
const cliArgs = (request: { payload: Record<string, unknown> }) => (request.payload.arg as string[]) ?? [];

describe("bisync mass-delete guard (#557)", () => {
  it("does not disable the guard on an ordinary two-way pass", () => {
    expect(cliArgs(bisync(false, true)).join(" ")).not.toContain("--force");
    expect(bisync(false, false).payload.force).toBeUndefined();
  });

  it("keeps --force on the re-baseline pass, where nothing is deleted anyway", () => {
    expect(cliArgs(bisync(true, true)).join(" ")).toContain("--force");
    expect(bisync(true, false).payload).toMatchObject({ force: true, resync: true });
  });

  it("still asks for the re-baseline itself, so dropping force cannot break seeding a new pair", () => {
    expect(cliArgs(bisync(true, true)).join(" ")).toContain("--resync");
    expect(bisync(false, false).payload.resync).toBeUndefined();
  });

  it("leaves one-way syncs alone: they were never force'd and are not bisync", () => {
    const push = buildRcloneTransferRequest({
      direction: "push",
      localPath: "/workspace/knowledge",
      remotePath: "drive:Knowledge",
      memoryOnlyConfig: false,
    });
    expect(push.endpoint).toBe("sync/sync");
    expect(push.payload.force).toBeUndefined();
  });
});

describe("what the operator is told when the guard fires (#557)", () => {
  // rclone: "too many deletes (>50%, 12 of 20) on Path1 drive:Knowledge. Run
  // with --force if desired." (cmd/bisync/deltas.go, excessDeletes)
  const abort = "bisync aborted: too many deletes (>50%, 12 of 20) on Path1 drive:Knowledge. Run with --force if desired.";

  it("names the guard rather than claiming the folder needs a fresh baseline", () => {
    const classified = classifySyncError(abort);
    expect(classified?.kind).toBe("mass_delete_guard");
    // The sentence has to say it is deliberate, that nothing was changed, and
    // what to do either way -- an operator reading "failed" would go looking
    // for a broken sync that is not broken.
    expect(classified?.message).toContain("Stopped on purpose");
    expect(classified?.message).toContain("safety check, not a failure");
    expect(classified?.message).toContain("sync again");
    expect(classified?.detail).toContain("too many deletes");
  });

  it("still classifies a genuine missing baseline as a baseline problem", () => {
    const classified = classifySyncError("bisync aborted: cannot find prior Path1 listing");
    expect(classified?.kind).toBe("baseline");
  });

  it("does not promise a re-baseline for an abort it cannot place", () => {
    // "bisync aborted" is bisync's wording for EVERY abort, so it no longer
    // earns the baseline sentence: that sentence promises an automatic
    // re-baseline, and since #557 one only follows for the phrases that
    // literally say the baseline is missing. An unrecognised abort keeps its
    // own text instead of a reassurance that would not come true.
    const classified = classifySyncError("bisync aborted: something new upstream");
    expect(classified?.kind).toBe("unknown");
    expect(classified?.detail).toContain("something new upstream");
    expect(classified?.message).not.toContain("re-baseline");
  });

  it("keeps the classifier and the retry agreeing on what a missing baseline is", () => {
    // Two readers of one vocabulary: classifySyncError says "it will
    // re-baseline automatically" and needsResync is what makes that true. They
    // are matched on the same three phrases on purpose.
    for (const text of ["Must run --resync", "cannot find prior Path1 listing", "empty prior listing"]) {
      expect(classifySyncError(`bisync aborted: ${text}`)?.kind).toBe("baseline");
    }
  });
});

describe("a safety abort is never answered with a re-baseline (#557)", () => {
  const abort = "bisync aborted: too many deletes (>50%, 12 of 20) on Path1 drive:Knowledge. Run with --force if desired.";

  it("does not re-baseline after the guard fires", () => {
    // The behavioural half. Re-running this with --resync would copy the
    // missing files back and bury the signal: the operator would see a folder
    // that quietly refilled instead of a folder that stopped and said why.
    expect(syncErrorNeedsResync(abort)).toBe(false);
  });

  it("still re-baselines when the baseline is genuinely missing", () => {
    expect(syncErrorNeedsResync("bisync aborted: cannot find prior Path1 listing")).toBe(true);
    expect(syncErrorNeedsResync("Must run --resync to recover")).toBe(true);
    expect(syncErrorNeedsResync("empty prior listing")).toBe(true);
  });

  it("does not re-baseline on an abort it cannot place, or on nothing at all", () => {
    expect(syncErrorNeedsResync("bisync aborted: something new upstream")).toBe(false);
    expect(syncErrorNeedsResync(undefined)).toBe(false);
    expect(syncErrorNeedsResync("")).toBe(false);
  });

  it("puts the guard first when one error string carries both, which is a shape we produce ourselves", () => {
    // refreshSyncOperation appends rclone's stats lastError to the job error
    // ("`${errorText}: ${lastError}`", workspace-sync.ts), so a stored row can
    // legitimately carry the guard's text AND a baseline phrase. Order decides
    // the answer, and getting it wrong is the dangerous direction: we would
    // re-baseline the folder the guard just refused to empty.
    const combined =
      "bisync aborted: too many deletes (>50%, 12 of 20) on Path1 drive:Knowledge. Run with --force if desired."
      + ": Must run --resync to recover";
    expect(classifySyncError(combined)?.kind).toBe("mass_delete_guard");
    expect(syncErrorNeedsResync(combined)).toBe(false);
  });

  it("agrees with what the operator was told, on the same inputs", () => {
    // The sentence classifySyncError produces promises an automatic
    // re-baseline; syncErrorNeedsResync is what delivers it. They read one
    // constant, so this holds by construction rather than by coincidence --
    // break either regex and both sides move together.
    for (const text of ["cannot find prior Path1 listing", "Must run --resync", "empty prior listing"]) {
      expect(classifySyncError(text)?.kind).toBe("baseline");
      expect(syncErrorNeedsResync(text)).toBe(true);
    }
    expect(classifySyncError(abort)?.kind).toBe("mass_delete_guard");
    expect(syncErrorNeedsResync(abort)).toBe(false);
  });
});
