import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { getChatCatalogDb } from "player-one/plugin-sdk/chat-catalog";

const sessionStoreState = vi.hoisted(() => ({ sessionFile: "" }));

// Chunk 19 moved the module into the runtime, so it binds `SessionStore` from
// `config/sessions.ts` directly rather than through the config-runtime seam.
// A double aimed at the seam is inert against it -- the real store answered,
// and three cases went quietly green for the wrong reason.
vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../runtime/src/config/sessions.js")>();
  return {
    ...original,
    SessionStore: {
      ...original.SessionStore,
      get: vi.fn(() => ({ sessionId: "session-test", sessionFile: sessionStoreState.sessionFile })),
    },
  };
});

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  lastAbortMs,
  lastOperatorMessageMs,
  wasSessionInterruptedByOperator,
} from "../../runtime/src/sessions/operator-engagement.js";
import { sessionIndexOnStart } from "../../runtime/src/chat-catalog/session-index.js";

let tempDir: string;
let transcriptPath: string;
let agentId: string;
let sessionKey: string;
const sessionId = "session-test";

function writeSession(lines: unknown[]): void {
  nodeFs.writeFileSync(
    transcriptPath,
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
}

function setLastExternalUserAt(timestamp: string): void {
  getChatCatalogDb().prepare(
    "UPDATE session_index SET lastExternalUserAt = ? WHERE sessionKey = ?",
  ).run(timestamp, sessionKey);
}

beforeEach(() => {
  agentId = `operator-engagement-test-${randomUUID()}`;
  sessionKey = `agent:${agentId}:subagent:test`;
  tempDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-engagement-"));
  transcriptPath = nodePath.join(tempDir, `${sessionId}.jsonl`);
  sessionStoreState.sessionFile = transcriptPath;
  setDbPathForTests(nodePath.join(tempDir, "operator-engagement.db"));
  sessionIndexOnStart({ sessionKey, sessionId, agentId });
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  sessionStoreState.sessionFile = "";
  nodeFs.rmSync(tempDir, { recursive: true, force: true });
});

describe("operator engagement index", () => {
  it("reads the exact session's indexed external-user timestamp", () => {
    const ts = "2026-06-09T17:00:00.000Z";
    setLastExternalUserAt(ts);

    expect(lastOperatorMessageMs(sessionKey)).toBe(new Date(ts).getTime());
  });

  it("does not infer engagement by reading user-role transcript history", () => {
    writeSession([
      {
        type: "message",
        timestamp: "2026-06-09T17:00:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Please change direction." }],
        },
      },
    ]);

    expect(lastOperatorMessageMs(sessionKey)).toBeNull();
  });

  it("keys on reasons that exist in runtime's abort vocabulary (#547)", async () => {
    // The reader hardcodes two strings from runtime's AbortReason union, which
    // is a copy across the package boundary. If a rename lands there and not
    // here, this predicate stops recognising a real operator stop and says
    // nothing about it: the orchestrator would simply resume through
    // interruptions. isAbortReason is the vocabulary's own guard.
    const { isAbortReason } = await import("../../runtime/src/agents/abort-reason.js");

    expect(isAbortReason("user_stop")).toBe(true);
    expect(isAbortReason("stop_command")).toBe(true);
  });

  it("does not blame the operator for a gateway takedown (#547)", () => {
    // A takedown writes the same `error: "aborted"` as a user stop. Reading it
    // as the operator made a deploy restart mid-task pause an orchestrated job
    // with "Operator interrupted task X" against someone who did nothing.
    const operatorTs = "2026-06-09T17:00:00.000Z";
    const abortTs = "2026-06-09T17:01:00.000Z";
    setLastExternalUserAt(operatorTs);
    writeSession([
      {
        type: "custom",
        customType: "player-one:prompt-error",
        timestamp: abortTs,
        data: { error: "aborted", abortReason: "unknown" },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(false);
  });

  it("still counts a genuine user stop, which is what this predicate is for", () => {
    // The direction that must not regress: attributing positively is only safe
    // if the operator case is actually attributed.
    const operatorTs = "2026-06-09T17:00:00.000Z";
    const abortTs = "2026-06-09T17:01:00.000Z";
    setLastExternalUserAt(operatorTs);
    writeSession([
      {
        type: "custom",
        customType: "player-one:prompt-error",
        timestamp: abortTs,
        data: { error: "aborted", abortReason: "user_stop" },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(true);
  });

  it("counts a /stop text command as the operator too", () => {
    const abortTs = "2026-06-09T17:01:00.000Z";
    setLastExternalUserAt("2026-06-09T17:00:00.000Z");
    writeSession([
      {
        type: "custom",
        customType: "player-one:prompt-error",
        timestamp: abortTs,
        data: { error: "aborted", abortReason: "stop_command" },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(true);
  });

  it("treats an abort after the latest operator message as an interrupt pause", () => {
    const operatorTs = "2026-06-09T17:00:00.000Z";
    const abortTs = "2026-06-09T17:01:00.000Z";
    setLastExternalUserAt(operatorTs);
    writeSession([
      {
        type: "custom",
        customType: "player-one:prompt-error",
        timestamp: abortTs,
        data: { error: "aborted" },
      },
    ]);

    expect(lastAbortMs(sessionKey)).toBe(new Date(abortTs).getTime());
    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(true);
  });

  it("clears the interrupt pause once the operator sends a later instruction", () => {
    setLastExternalUserAt("2026-06-09T17:02:00.000Z");
    writeSession([
      {
        type: "custom",
        customType: "player-one:prompt-error",
        timestamp: "2026-06-09T17:01:00.000Z",
        data: { error: "aborted" },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(false);
  });
});
