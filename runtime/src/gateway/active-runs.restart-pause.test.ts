import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const systemEntryMocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("./system-entry.js", () => systemEntryMocks);

import {
  markRunActive,
  markRunEnded,
  prepareGatewayRestartRecoveryForOperatorTurn,
  recoverInterruptedRuns,
  registerGatewayRestartRecoveryRun,
} from "./active-runs.js";
import { markReleased, notePause, readPause } from "./restart-pause-store.js";

/**
 * The boot sweep notes a session the restart-loop safeguard pauses, and says in
 * the model-facing notice who can release it (A-1125-32). The pause is noted
 * where the third restart is delivered and where the fourth is stopped.
 */

const NOW = Date.now();
const HOUR_MS = 60 * 60 * 1000;
const SESSION = "agent:arc-coder:acp:worker-1";

let stateDir: string;
let previousStateDir: string | undefined;

/** A stale marker: an ordinary run (no count), or the recovery turn of a chain that already restarted `recoveryRestartCount` times. */
function seedMarker(recoveryRestartCount: number | undefined, instanceId: string, root = "interrupted-run"): void {
  fs.writeFileSync(
    path.join(stateDir, "active-runs.json"),
    JSON.stringify([
      {
        sessionKey: SESSION,
        runId: recoveryRestartCount === undefined ? root : `${root}:gateway-restart:previous`,
        instanceId,
        startedAt: NOW + 123,
        ...(recoveryRestartCount === undefined
          ? {}
          : { recovery: "gateway-restart", recoveryRootRunId: root, recoveryRestartCount }),
      },
    ]),
  );
}

const recover = (deliver: Parameters<typeof recoverInterruptedRuns>[0]["deliver"]) =>
  recoverInterruptedRuns({ deliver, deliverWithRunAuthority: (params) => deliver(params) });

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-active-runs-pause-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  systemEntryMocks.appendSystemEntry.mockClear();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the pause is noted when the safeguard pauses a session", () => {
  it("notes a pause when the third restart's notice is delivered", async () => {
    seedMarker(2, "third-gateway");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    expect(readPause(SESSION)).toMatchObject({ restartCount: 3, rootRunId: "interrupted-run", operatorOnly: false });
  });

  it("notes a pause when the fourth restart is stopped without a turn", async () => {
    seedMarker(3, "fourth-gateway");
    const deliver = vi.fn(() => ({ deliveryId: "never", status: "queued" as const }));
    await recover(deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect(readPause(SESSION)).toMatchObject({ restartCount: 4, rootRunId: "interrupted-run" });
  });

  it.each([
    ["first", undefined],
    ["second", 1],
  ])("notes nothing for the %s restart", async (_which, previous) => {
    seedMarker(previous, "next-gateway");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    expect(readPause(SESSION)).toBeUndefined();
  });
});

describe("the third restart's notice says who can release the session", () => {
  it("names the operator, the session's lead and the operator's chat", async () => {
    seedMarker(2, "third-gateway");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    const text = (deliver.mock.calls[0] as unknown as [{ input: { text: string } }])[0].input.text;
    // The earlier wording still stands: the model stops and waits.
    expect(text).toMatch(/restart loop.*operator has explicitly instructed.*do not resume.*stop and wait.*overrides/is);
    expect(text).toMatch(/gateway-restart-released/);
    expect(text).toMatch(/lead/i);
  });

  it("names no release notice in the second loop's text, since none can arrive", async () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "first-run", now: NOW - 2 * HOUR_MS });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: NOW - HOUR_MS });
    seedMarker(2, "third-gateway", "second-run");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    const text = (deliver.mock.calls[0] as unknown as [{ input: { text: string } }])[0].input.text;
    expect(text).not.toMatch(/gateway-restart-released/);
    expect(text).toMatch(/operator has explicitly instructed.*do not resume/is);
  });

  it("says only the operator can release a session that looped again after a release", async () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "first-run", now: NOW - 2 * HOUR_MS });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: NOW - HOUR_MS });
    seedMarker(2, "third-gateway", "second-run");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    const text = (deliver.mock.calls[0] as unknown as [{ input: { text: string } }])[0].input.text;
    expect(text).toMatch(/released once already/i);
    expect(text).toMatch(/only the operator can release/i);
    expect(readPause(SESSION)).toMatchObject({ operatorOnly: true });
  });

  it("tells the card of an operator-only pause so, at the third restart and at the fourth that starts no turn", async () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "first-run", now: NOW - 2 * HOUR_MS });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: NOW - HOUR_MS });
    seedMarker(2, "third-gateway", "second-run");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    expect((deliver.mock.calls[0] as unknown as [{ input: { data: Record<string, unknown> } }])[0].input.data).toMatchObject({
      loopedAfterRelease: true,
    });

    seedMarker(3, "fourth-gateway", "second-run");
    await recover(deliver);
    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ recoveryStopped: true, loopedAfterRelease: true }) }),
    );
  });

  it("leaves the flag off a first pause", async () => {
    seedMarker(2, "third-gateway");
    const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
    await recover(deliver);
    expect(
      (deliver.mock.calls[0] as unknown as [{ input: { data: Record<string, unknown> } }])[0].input.data,
    ).not.toHaveProperty("loopedAfterRelease");
  });
});

describe("a pause ends when the operator writes in the chat, and for nothing else", () => {
  const registerRecovery = (runId: string) =>
    registerGatewayRestartRecoveryRun({
      deliveryId: "restart-delivery",
      sessionKey: SESSION,
      idempotencyKey: "interrupted-run:gateway-restart:third-gateway",
      inputKind: "system",
      payload: {
        version: 1,
        runDispatchId: runId,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Review the interrupted turn",
          data: { runId: "interrupted-run", restartId: "third-gateway", restartCount: 3, rootRunId: "interrupted-run" },
        },
        consumeOnClaim: true,
      },
      attempts: 0,
      availableAt: 1,
      createdAt: 1,
      updatedAt: 1,
      consumedOnClaim: true,
    });

  it("does not count the count-3 recovery turn itself as the session moving on", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "interrupted-run", now: NOW });
    seedMarker(undefined, "third-gateway");
    registerRecovery("recovery-run");
    markRunActive({ sessionKey: SESSION, runId: "recovery-run" });
    expect(readPause(SESSION)?.resumedAt).toBeUndefined();
    markRunEnded({ runId: "recovery-run" });
  });

  it("counts the operator typing in the chat as the session moving on", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "interrupted-run", now: NOW });
    prepareGatewayRestartRecoveryForOperatorTurn({ sessionKey: SESSION, chatAbortControllers: new Map() });
    expect(readPause(SESSION)?.resumedAt).toBeDefined();
  });

  it("does not count a run a timer, a lock wake or a teammate's ping started: the lead can still release it", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "interrupted-run", now: NOW });
    markRunActive({ sessionKey: SESSION, runId: "timer-turn" });
    markRunEnded({ runId: "timer-turn" });
    markRunActive({ sessionKey: SESSION, runId: "ping-turn" });
    markRunEnded({ runId: "ping-turn" });
    expect(readPause(SESSION)?.resumedAt).toBeUndefined();
  });

  it("notes the pause the lazy fallback finds without that run having ended it", () => {
    seedMarker(2, "third-gateway");
    markRunActive({ sessionKey: SESSION, runId: "next-turn" });
    expect(readPause(SESSION)).toMatchObject({ restartCount: 3, rootRunId: "interrupted-run" });
    expect(readPause(SESSION)?.resumedAt).toBeUndefined();
    markRunEnded({ runId: "next-turn" });
  });
});
