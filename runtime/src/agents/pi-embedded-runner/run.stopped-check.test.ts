import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let postCompactionHold: typeof import("../pins/post-compaction-hold.js");
let SessionStore: typeof import("../../config/sessions.js").SessionStore;
let resolveGatewaySessionStoreTarget: typeof import("../../gateway/session-utils.js").resolveGatewaySessionStoreTarget;

const SESSION_KEY = "agent:main:main";
let directory: string;

describe("a run stopped during the check that follows a compaction", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    postCompactionHold = await import("../pins/post-compaction-hold.js");
    ({ SessionStore } = await import("../../config/sessions.js"));
    ({ resolveGatewaySessionStoreTarget } = await import("../../gateway/session-utils.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "run-stopped-check-"));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function runAndStopTheCheck(params: { discardAbortedTurnWithoutReply?: true } = {}) {
    const config = {
      agents: { defaults: { workspace: directory }, list: [{ id: "main", default: true, workspace: directory }] },
      session: { store: path.join(directory, "sessions-{agentId}.json") },
    } as PlayerOneConfig;
    const pin = {
      id: "text:deadbeef",
      kind: "text",
      value: "Read the working note.",
      triggers: ["post-compaction"],
      by: { sessionKey: SESSION_KEY },
      at: 1,
    };
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg: config, key: SESSION_KEY });
    await SessionStore.upsert(storePath, SESSION_KEY, {
      sessionId: overflowBaseRunParams.sessionId,
      updatedAt: Date.now(),
      pins: [pin],
    } as SessionEntry);
    await postCompactionHold.armPostCompactionHold({ cfg: config, sessionKey: SESSION_KEY, operationId: "op-1" });
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ aborted: true }));
    return await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config,
      workspaceDir: directory,
      sessionKey: SESSION_KEY,
      sessionFile: path.join(directory, "chat.jsonl"),
      ...params,
    });
  }

  it("says that its message was never handed to the model", async () => {
    const result = await runAndStopTheCheck();

    // The check alone ran, not the turn's own attempt.
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
    expect(result.meta).toMatchObject({ aborted: true, stoppedBeforePrompt: true });
  });

  it("does not say so for a turn that leaves nothing when it is stopped", async () => {
    const result = await runAndStopTheCheck({ discardAbortedTurnWithoutReply: true });

    expect(result.meta.aborted).toBe(true);
    expect(result.meta.stoppedBeforePrompt).toBeUndefined();
  });
});
