/**
 * What a voice recording's sender is told when the chat's account pool is why nothing transcribed it: read from the
 * real pool store in the recording's turn, the pool named to the turn's own person only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lack = vi.hoisted(() => ({
  value: undefined as { poolName?: string; message?: string } | undefined,
  stopped: false,
}));
vi.mock("./recording-transcriber.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./recording-transcriber.js")>()),
  transcriptionPoolLack: () => lack.value,
  transcriptionStoppedPastSeam: () => lack.stopped,
}));

import { resetRoutingDbDegradedWarnForTests } from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { runForSandboxedReader, runInTurnUseScope } from "../agents/turn-use-scope.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { MediaUnderstandingSkipError } from "./errors.js";
import { emptyChainPoolRefusal, failedTranscriptionPoolRefusal } from "./recording-pool-refusal.js";

const OWNER = { outside: false, unattended: false };
const OUTSIDER = { outside: true, unattended: false };
const G1_OFF =
  "This chat's pool G1 has transcription switched off. Switch the chat's pool, or switch Transcription on for G1 under Advanced on Admin > Accounts & Pools.";

function writePool(id: string, name: string, transcriptionOff: boolean) {
  writeAccountPool({
    id,
    name,
    isDefault: id === "default",
    accountOrder: ["openai:g1"],
    strategy: { kind: "inherit" },
    ...(transcriptionOff ? { disabledKinds: { transcription: true } } : {}),
  });
}

/** The error a transcription call fails with when the seam refuses the provider for the chat's pool. */
function refusedForPool(lacksKind: boolean) {
  return new MediaUnderstandingSkipError(
    "no-connection",
    "OpenAI (work) isn't used for this in this chat's account pool, G1.",
    "not-in-pool",
    lacksKind,
  );
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "p1-recording-pool-"));
  closePlayerOneDb();
  resetRoutingDbDegradedWarnForTests();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  lack.value = undefined;
  lack.stopped = false;
});
afterEach(() => {
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  resetRoutingDbDegradedWarnForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("a transcription refused because the chat's pool has transcription switched off", () => {
  it("tells the chat's own person the pool and how to switch it on, and no account", () => {
    writePool("g1", "G1", true);
    const refusal = runInTurnUseScope({ ...OWNER, poolId: "g1" }, () =>
      failedTranscriptionPoolRefusal(refusedForPool(true)),
    );
    expect(refusal).toBe(G1_OFF);
    expect(refusal).not.toMatch(/OpenAI|work/);
  });

  it("tells an outsider the reason only", () => {
    writePool("g1", "G1", true);
    expect(
      runInTurnUseScope({ ...OUTSIDER, poolId: "g1" }, () => failedTranscriptionPoolRefusal(refusedForPool(true))),
    ).toBe("This chat's account pool has transcription switched off.");
  });

  it("names Default Pool for a chat on it", () => {
    writePool("default", "Default Pool", true);
    expect(
      runInTurnUseScope({ ...OWNER, poolId: "default" }, () => failedTranscriptionPoolRefusal(refusedForPool(true))),
    ).toContain("This chat's pool Default Pool has transcription switched off.");
  });

  it("leaves every other failure to the caller, in the same pool", () => {
    writePool("g1", "G1", true);
    for (const error of [
      refusedForPool(false),
      new MediaUnderstandingSkipError("no-connection", "x", "unavailable"),
      new MediaUnderstandingSkipError("tooSmall", "Audio attachment 1 is too small"),
      new Error("Audio transcription failed (HTTP 500)"),
      undefined,
    ]) {
      expect(
        runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => failedTranscriptionPoolRefusal(error)),
      ).toBeUndefined();
    }
  });
});

describe("a recording with no transcriber to try", () => {
  it("says transcription is switched off before it says the pool lacks an account", () => {
    writePool("g1", "G1", true);
    lack.value = { poolName: "G1" };
    expect(runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => emptyChainPoolRefusal({}))).toBe(G1_OFF);
  });

  it("does not name the pool to a sandboxed session", () => {
    writePool("g1", "G1", true);
    lack.value = {};
    expect(
      runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => runForSandboxedReader(() => emptyChainPoolRefusal({}))),
    ).toBe("This chat's account pool has transcription switched off.");
  });

  it("says transcription is switched off when a provider that could serve was stopped", () => {
    writePool("default", "Default Pool", true);
    lack.stopped = true;
    expect(runInTurnUseScope({ ...OWNER, poolId: "default" }, () => emptyChainPoolRefusal({}))).toContain(
      "This chat's pool Default Pool has transcription switched off.",
    );
  });

  it("answers nothing in a switched-off pool when no provider could serve anyway", () => {
    writePool("g1", "G1", true);
    expect(runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => emptyChainPoolRefusal({}))).toBeUndefined();
  });

  it("answers nothing for a turn that names no pool, whatever Default Pool has switched off", () => {
    writePool("default", "Default Pool", true);
    lack.stopped = true;
    expect(runInTurnUseScope(OUTSIDER, () => emptyChainPoolRefusal({}))).toBeUndefined();
  });

  it("passes on the pool's own sentence when the pools can't be read", () => {
    lack.value = { message: "the pools can't be read" };
    expect(runInTurnUseScope({ ...OWNER, poolId: "__unreadable__" }, () => emptyChainPoolRefusal({}))).toBe(
      "the pools can't be read",
    );
  });

  it("says the pool lacks an account when transcription is on", () => {
    writePool("g1", "G1", false);
    lack.value = { poolName: "G1" };
    expect(runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => emptyChainPoolRefusal({}))).toContain(
      "This chat's pool G1 has no voice account that transcribes recordings.",
    );
  });

  it("answers nothing when the pool is not why, or no such pool can be read", () => {
    writePool("g1", "G1", false);
    expect(runInTurnUseScope({ ...OWNER, poolId: "g1" }, () => emptyChainPoolRefusal({}))).toBeUndefined();
    expect(runInTurnUseScope({ ...OWNER, poolId: "gone" }, () => emptyChainPoolRefusal({}))).toBeUndefined();
  });
});
