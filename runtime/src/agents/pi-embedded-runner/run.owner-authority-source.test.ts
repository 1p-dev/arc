import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { TURN_START_MESSAGE_FIELD } from "../../sessions/turn-start-stamp.js";
import { makeAttemptResult, mockOverflowRetrySuccess } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedCompactDirect,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let readRunOperatorTypedText: typeof import("../run-operator-text.js").readRunOperatorTypedText;
let shareMemberWordsInTurn: typeof import("../share-member-turn.js").shareMemberWordsInTurn;
let shareWakeWithoutOperatorWords: typeof import("../share-member-turn.js").shareWakeWithoutOperatorWords;
let resetShareMemberTurns: typeof import("../share-member-turn.js").resetShareMemberTurnsForTest;
let postCompactionHold: typeof import("../pins/post-compaction-hold.js");
let SessionStore: typeof import("../../config/sessions.js").SessionStore;
let resolveGatewaySessionStoreTarget: typeof import("../../gateway/session-utils.js").resolveGatewaySessionStoreTarget;
let setActiveEmbeddedRun: typeof import("./runs.js").setActiveEmbeddedRun;
let resetActiveRuns: typeof import("./runs.js").__testing;

/**
 * FAIL 2 of the int-7 probe of mai (.local/next-stage/mai-probe-int7.md): every
 * live `[tools-load]` owner-only refusal read `authoritySource=absent`, on both
 * ingresses, so the diagnostic 0.3.209 shipped could not report which arm of the
 * one resolver produced the verdict.
 *
 * The gap was here. Every other hop carries `ownerAuthoritySource` -- the agent
 * RPC, `commands/agent.ts`, `run/attempt.ts`, `pi-tools.ts`, `player-one-tools.ts`,
 * `core-tools-install.ts` -- but this runner builds its downstream arguments as
 * explicit field lists, and those lists named `senderIsOwner` alone. The
 * authority reached tool registration; the source naming it did not.
 */
describe("runEmbeddedPiAgent carries the owner-authority source to tool registration", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    ({ readRunOperatorTypedText } = await import("../run-operator-text.js"));
    ({
      shareMemberWordsInTurn,
      shareWakeWithoutOperatorWords,
      resetShareMemberTurnsForTest: resetShareMemberTurns,
    } = await import("../share-member-turn.js"));
    postCompactionHold = await import("../pins/post-compaction-hold.js");
    ({ SessionStore } = await import("../../config/sessions.js"));
    ({ resolveGatewaySessionStoreTarget } = await import("../../gateway/session-utils.js"));
    ({ setActiveEmbeddedRun, __testing: resetActiveRuns } = await import("./runs.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    // Every case runs as the same run id, and a check after a compaction is noted by its run id.
    resetShareMemberTurns();
  });

  it("hands the attempt the arm the verdict came from, beside the verdict", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: false,
      ownerAuthoritySource: "none",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ senderIsOwner: false, ownerAuthoritySource: "none" }),
    );
  });

  it("names the session-stamp arm, which is the reading the flip needed", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" }),
    );
  });

  it("leaves the source absent when the caller resolved none, so a registration gap stays legible", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, senderIsOwner: false });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(expect.objectContaining({ ownerAuthoritySource: undefined }));
  });

  it("holds what the operator typed while the run lasts, and only for the run that has it", async () => {
    const held: Array<string | undefined> = [];
    mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
      held.push(readRunOperatorTypedText((params as { runId: string }).runId));
      return makeAttemptResult();
    });
    const { runId } = overflowBaseRunParams;

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, operatorTypedText: "Join this." });
    expect(readRunOperatorTypedText(runId)).toBeUndefined();
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, prompt: "Join this." });

    expect(held).toEqual(["Join this.", undefined]);
  });

  it("takes over what a share member had said in the turn a restart cut off", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "run-restart-"));
    const sessionFile = path.join(directory, "chat.jsonl");
    const words = {
      type: "custom_message",
      customType: "player-one.mid_turn_message",
      details: {
        inputProvenance: { kind: "remote_peer", sourceChannel: "share" },
        [TURN_START_MESSAGE_FIELD]: "turn-cut-off",
      },
    };
    fs.writeFileSync(sessionFile, `${JSON.stringify(words)}\n`);
    const { sessionId } = overflowBaseRunParams;
    let inTurn: boolean | undefined;
    mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
      const { turnStartId } = params as { turnStartId?: string };
      setActiveEmbeddedRun(sessionId, { turnStartId } as never);
      inTurn = shareMemberWordsInTurn(sessionId);
      return makeAttemptResult();
    });
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        sessionFile,
        inputSystemEntry: { type: "gateway-restart", text: "Arc restarted.", idempotencyKey: "restart-1" },
      });
    } finally {
      resetActiveRuns.resetActiveEmbeddedRuns();
      fs.rmSync(directory, { recursive: true, force: true });
    }
    expect(inTurn).toBe(true);
  });

  it("notes a turn a share's wake starts, and no other turn", async () => {
    const { sessionId } = overflowBaseRunParams;
    const noted: boolean[] = [];
    mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
      const { turnStartId } = params as { turnStartId?: string };
      setActiveEmbeddedRun(sessionId, { turnStartId } as never);
      noted.push(shareWakeWithoutOperatorWords(sessionId));
      return makeAttemptResult();
    });
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        inputSystemEntry: { type: "share-wake", text: "Wake now.", idempotencyKey: "wake-1" },
      });
      await runEmbeddedPiAgent({ ...overflowBaseRunParams });
    } finally {
      resetActiveRuns.resetActiveEmbeddedRuns();
    }
    expect(noted).toEqual([true, false]);
  });

  it.each([
    ["a share's wake starts", "share-wake", { member: false, wake: true }],
    ["a member's words had joined before a restart", "gateway-restart", { member: true, wake: false }],
  ] as const)("holds the check after a compaction to the rule of a turn %s", async (_name, type, rule) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "run-check-turn-"));
    const sessionKey = "agent:main:main";
    const { sessionId, runId } = overflowBaseRunParams;
    const config = {
      agents: { defaults: { workspace: directory }, list: [{ id: "main", default: true, workspace: directory }] },
      session: { store: path.join(directory, "sessions-{agentId}.json") },
    } as PlayerOneConfig;
    const sessionFile = path.join(directory, "chat.jsonl");
    const words = {
      type: "custom_message",
      customType: "player-one.mid_turn_message",
      details: {
        inputProvenance: { kind: "remote_peer", sourceChannel: "share" },
        [TURN_START_MESSAGE_FIELD]: "turn-cut-off",
      },
    };
    fs.writeFileSync(sessionFile, `${JSON.stringify(words)}\n`);
    const pin = {
      id: "text:deadbeef",
      kind: "text",
      value: "Read the working note.",
      triggers: ["post-compaction"],
      by: { sessionKey },
      at: 1,
    };
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg: config, key: sessionKey });
    await SessionStore.upsert(storePath, sessionKey, { sessionId, updatedAt: Date.now(), pins: [pin] } as SessionEntry);
    await postCompactionHold.armPostCompactionHold({ cfg: config, sessionKey, operationId: "op-1" });

    const held: Array<{ runId: string; member: boolean; wake: boolean }> = [];
    mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
      const attempt = params as { runId: string; turnStartId?: string };
      setActiveEmbeddedRun(sessionId, { runId: attempt.runId, turnStartId: attempt.turnStartId } as never);
      held.push({
        runId: attempt.runId,
        member: shareMemberWordsInTurn(sessionId),
        wake: shareWakeWithoutOperatorWords(sessionId),
      });
      await postCompactionHold.confirmPostCompactionHold({ cfg: config, sessionKey, confirmedPins: [pin.id] });
      return makeAttemptResult();
    });
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        config,
        workspaceDir: directory,
        sessionKey,
        sessionFile,
        inputSystemEntry: { type, text: "Entry.", idempotencyKey: "entry-1" },
      });
    } finally {
      resetActiveRuns.resetActiveEmbeddedRuns();
      fs.rmSync(directory, { recursive: true, force: true });
    }
    expect(held).toEqual([
      { runId: `${runId}:post-compaction-check:1`, ...rule },
      { runId, ...rule },
    ]);
  });

  it("hands the attempt a scheduled task's steering closure", async () => {
    // A cron job bound to an existing chat closes its run to mid-turn
    // messages (cron/isolated-agent/run.ts). The attempt builds the handle that
    // enforces it, and this runner's explicit field list must not drop it.
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, closedToSteering: "scheduled-task" });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ closedToSteering: "scheduled-task" }),
    );
  });

  it("hands the attempt where a scheduled job's answer is delivered", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());
    const answerTarget = { channel: "telegram", to: "-1001" };

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, trigger: "cron", answerTarget });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(expect.objectContaining({ trigger: "cron", answerTarget }));
  });

  it("carries it into the compaction run's runtime context too", async () => {
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });

    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeContext: expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "connection" }),
      }),
    );
  });
});
