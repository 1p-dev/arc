import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { getChatCatalogDb } from "openclaw/plugin-sdk/chat-catalog";

const sessionStoreState = vi.hoisted(() => ({ sessionFile: "" }));

vi.mock("openclaw/plugin-sdk/config-runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("openclaw/plugin-sdk/config-runtime")>();
  return {
    ...original,
    SessionStore: {
      ...original.SessionStore,
      get: vi.fn(() => ({ sessionId: "session-test", sessionFile: sessionStoreState.sessionFile })),
    },
  };
});

import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  lastAbortMs,
  lastOperatorMessageMs,
  wasSessionInterruptedByOperator,
} from "../../plugin/src/operator-engagement.js";
import { sessionIndexOnStart } from "../../plugin/src/session-index.js";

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

  it("treats an abort after the latest operator message as an interrupt pause", () => {
    const operatorTs = "2026-06-09T17:00:00.000Z";
    const abortTs = "2026-06-09T17:01:00.000Z";
    setLastExternalUserAt(operatorTs);
    writeSession([
      {
        type: "custom",
        customType: "openclaw:prompt-error",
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
        customType: "openclaw:prompt-error",
        timestamp: "2026-06-09T17:01:00.000Z",
        data: { error: "aborted" },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(false);
  });
});
