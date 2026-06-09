import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import {
  lastAbortMs,
  lastOperatorMessageMs,
  wasSessionInterruptedByOperator,
} from "../../plugin/src/operator-engagement.js";

let agentDir: string;
let agentId: string;
let sessionKey: string;
const sessionId = "session-test";

function writeSession(lines: unknown[]): void {
  const sessionsDir = nodePath.join(agentDir, "sessions");
  nodeFs.mkdirSync(sessionsDir, { recursive: true });
  nodeFs.writeFileSync(
    nodePath.join(sessionsDir, "sessions.json"),
    JSON.stringify({ [sessionKey]: { sessionId } }, null, 2),
  );
  nodeFs.writeFileSync(
    nodePath.join(sessionsDir, `${sessionId}.jsonl`),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
}

beforeEach(() => {
  agentId = `operator-engagement-test-${randomUUID()}`;
  sessionKey = `agent:${agentId}:subagent:test`;
  agentDir = nodePath.join(nodeOs.homedir(), ".openclaw", "agents", agentId);
});

afterEach(() => {
  nodeFs.rmSync(agentDir, { recursive: true, force: true });
});

describe("operator engagement transcript scan", () => {
  it("detects real operator messages inside OpenClaw transcript envelopes", () => {
    const ts = "2026-06-09T17:00:00.000Z";
    writeSession([
      {
        type: "message",
        timestamp: ts,
        message: {
          role: "user",
          content: [{ type: "text", text: "Please change direction." }],
        },
      },
    ]);

    expect(lastOperatorMessageMs(sessionKey)).toBe(new Date(ts).getTime());
  });

  it("ignores synthetic task events as operator engagement", () => {
    writeSession([
      {
        type: "message",
        timestamp: "2026-06-09T17:00:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "[[oc:task-event]] {}\n\nTask completed." }],
        },
      },
    ]);

    expect(lastOperatorMessageMs(sessionKey)).toBeNull();
  });

  it("treats an abort after the latest operator message as an interrupt pause", () => {
    const operatorTs = "2026-06-09T17:00:00.000Z";
    const abortTs = "2026-06-09T17:01:00.000Z";
    writeSession([
      {
        type: "message",
        timestamp: operatorTs,
        message: {
          role: "user",
          content: [{ type: "text", text: "Start." }],
        },
      },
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
    writeSession([
      {
        type: "custom",
        customType: "openclaw:prompt-error",
        timestamp: "2026-06-09T17:01:00.000Z",
        data: { error: "aborted" },
      },
      {
        type: "message",
        timestamp: "2026-06-09T17:02:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Now do this instead." }],
        },
      },
    ]);

    expect(wasSessionInterruptedByOperator(sessionKey)).toBe(false);
  });
});
