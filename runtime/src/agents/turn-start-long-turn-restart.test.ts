/**
 * Verifies post-restart turn-start verification across multi-megabyte turns
 * (>8 MiB of trailing tool results) by stamping the active run's runtime-minted
 * `playerOneTurnStart` on persisted assistant messages and steered custom
 * messages while keeping `toolResult` entries unstamped and leaving the 8 MiB
 * scan cap and `outside-turn-gate.ts` untouched.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { TRANSCRIPT_TURN_START_SCAN_MAX_BYTES } from "../sessions/transcript-tail-text.js";
import {
  latestTurnStartIdOfTranscriptText,
  stampTurnStartOnCustomMessageDetails,
  stampTurnStartOnMessage,
  TURN_START_MESSAGE_FIELD,
} from "../sessions/turn-start-stamp.js";
import { readSessionTurnStartCheck } from "../sessions/turn-start-transcript.js";
import type { RunEmbeddedPiAgentParams } from "./pi-embedded-runner/run/params.js";
import { persistSessionTurnStart } from "./pi-embedded-runner/run/session-last-turn-store.js";
import { isSessionTurnRun, resetSessionLastTurnsForTests } from "./pi-embedded-runner/run/session-last-turn.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";
import { withSessionPassOnMark } from "./tools/policy/inside-session.js";
import { checkOutsideTurnToolCall, OUTSIDE_TURN_ERROR_CODE } from "./tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;
const RESTART_RESUME = {
  inputSystemEntry: { type: "gateway-restart" as const, text: "The gateway restarted while this turn was running." },
};

let tmpDir = "";
let counter = 0;

function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

function asAppendMessage(message: Record<string, unknown>): Parameters<SessionManager["appendMessage"]>[0] {
  return message as unknown as Parameters<SessionManager["appendMessage"]>[0];
}

function writeConfig(cfg: PlayerOneConfig): void {
  const cfgPath = path.join(tmpDir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot(cfg);
}

async function seedSessionRow(agentId: string, sessionKey: string, entry: Partial<SessionEntry>): Promise<string> {
  const storePath = resolveStorePath(undefined, { agentId });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const sessionId = entry.sessionId ?? `sess-${nextId("s")}`;
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  await updateSessionStore(storePath, "test:seed-long-turn", (store) => {
    store[sessionKey] = {
      sessionId,
      updatedAt: Date.now(),
      sessionFile,
      ...entry,
    };
  });
  return sessionFile;
}

function simulateGatewayRestart(): void {
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
}

/**
 * Append `pairs` of assistant tool-call + oversized image-block toolResult
 * messages through the guarded SessionManager so the transcript exceeds the
 * 8 MiB backward scan cap between the opening user message and EOF.
 * Image blocks (base64 PNG-like payloads) bypass text truncation just as real
 * screenshot `read` tool results do.
 */
function appendOversizedScreenshotToolSteps(
  sm: SessionManager,
  opts: { pairs: number; bytesPerImage: number; toolCallPrefix: string },
): void {
  const imageData = "A".repeat(opts.bytesPerImage);
  for (let i = 0; i < opts.pairs; i += 1) {
    const callId = `${opts.toolCallPrefix}-${i}`;
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `shot-${i}.png` } }],
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "image", data: imageData, mimeType: "image/png" }],
        isError: false,
        timestamp: Date.now(),
      }),
    );
  }
}

function assertOwnerToolsAllowed(runId: string, agentId: string): void {
  for (const toolName of ["exec", "lock", "journal", "timer"]) {
    expect(checkOutsideTurnToolCall({ toolName, runId, agentId }), `${toolName} should be allowed`).toEqual({
      allowed: true,
    });
  }
}

function assertOwnerToolsRefused(runId: string, agentId: string): void {
  for (const toolName of ["exec", "lock", "journal", "timer"]) {
    const decision = checkOutsideTurnToolCall({ toolName, runId, agentId });
    expect(decision.allowed, `${toolName} should be refused`).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    }
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-start-long-turn-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  writeConfig({
    agents: {
      list: [{ id: "main", default: true }, { id: "worker" }],
    },
  });
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_CONFIG_PATH === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("long >8 MiB turn-start stamping and post-restart verification", () => {
  it("(a) >8 MiB screenshot turn with stamped assistant messages matches after restart and keeps operator tools allowed", async () => {
    const sessionKey = "agent:main:aa:long-operator-turn";
    const turnStartId = "ts-operator-long-1";
    const sessionFile = await seedSessionRow("main", sessionKey, {
      sessionId: "sess-long-op",
      lastTurnStart: { sessionId: "sess-long-op", turnStartId, origin: "operator", at: Date.now() },
    });

    const sm = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "main",
      sessionKey,
      turnStartId,
    });
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: [{ type: "text", text: "Inspect all screenshots" }],
        timestamp: Date.now(),
      }),
    );
    // 12 x 800 KiB image tool results = ~9.6 MiB (> 8 MiB scan cap).
    appendOversizedScreenshotToolSteps(sm, { pairs: 12, bytesPerImage: 800 * 1024, toolCallPrefix: "op-shot" });

    const fileBytes = fs.statSync(sessionFile).size;
    expect(fileBytes).toBeGreaterThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES + 1024 * 1024);

    // Verify toolResult entries stayed unstamped and assistant entries carried the runtime turnStartId.
    const rawLines = fs
      .readFileSync(sessionFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> });
    const toolResults = rawLines.filter((e) => e.type === "message" && e.message?.role === "toolResult");
    const assistants = rawLines.filter((e) => e.type === "message" && e.message?.role === "assistant");
    expect(toolResults).toHaveLength(12);
    expect(assistants).toHaveLength(12);
    for (const tr of toolResults) {
      expect(tr.message?.[TURN_START_MESSAGE_FIELD]).toBeUndefined();
    }
    for (const asst of assistants) {
      expect(asst.message?.[TURN_START_MESSAGE_FIELD]).toBe(turnStartId);
    }

    // Simulate a gateway restart and resume the interrupted turn.
    simulateGatewayRestart();
    expect(readSessionTurnStartCheck(sessionKey)).toEqual({ status: "matched" });

    const resumedOrigin = withSessionPassOnMark(readTurnOrigin({ sessionKey, ...RESTART_RESUME }), sessionKey);
    expect(resumedOrigin.origin).toBe("operator");
    const runId = nextId("run-resume-op");
    holdRunTurnOrigin(runId, resumedOrigin, sessionKey);
    assertOwnerToolsAllowed(runId, "main");
  });

  it("(b) steered custom_message inside a >8 MiB turn stamps details.playerOneTurnStart and verifies after restart", async () => {
    const sessionKey = "agent:main:aa:long-steered-turn";
    const turnStartId = "ts-operator-steered-1";
    const sessionFile = await seedSessionRow("main", sessionKey, {
      sessionId: "sess-long-steered",
      lastTurnStart: { sessionId: "sess-long-steered", turnStartId, origin: "operator", at: Date.now() },
    });

    // Write the opening user + assistant message (flushing the file to disk), followed by >9 MiB of
    // unstamped toolResult lines so ONLY the steered custom_message sits within 8 MiB of EOF.
    const rawSm = SessionManager.open(sessionFile);
    rawSm.appendMessage(
      asAppendMessage({
        role: "user",
        content: [{ type: "text", text: "Start long run" }],
        [TURN_START_MESSAGE_FIELD]: turnStartId,
        timestamp: Date.now(),
      }),
    );
    rawSm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "raw-tr-0", name: "read", arguments: {} }],
        timestamp: Date.now(),
      }),
    );
    const bigPayload = "B".repeat(900 * 1024);
    for (let i = 0; i < 11; i += 1) {
      rawSm.appendMessage(
        asAppendMessage({
          role: "toolResult",
          toolCallId: `raw-tr-${i}`,
          toolName: "read",
          content: [{ type: "image", data: bigPayload, mimeType: "image/png" }],
          isError: false,
          timestamp: Date.now(),
        }),
      );
    }

    // Now persist a steered mid-turn custom_message through the guarded SessionManager,
    // including a caller-forged playerOneTurnStart that must be overwritten.
    const guarded = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "main",
      sessionKey,
      turnStartId,
    });
    guarded.appendCustomMessageEntry("player-one.mid_turn_message", "Keep going", false, {
      source: "user",
      displayText: "Keep going",
      [TURN_START_MESSAGE_FIELD]: "forged-custom-id",
    });

    expect(fs.statSync(sessionFile).size).toBeGreaterThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES + 1024 * 1024);

    // Check the custom_message entry on disk carries the runtime turnStartId (not the forged one).
    const lastLine = JSON.parse(fs.readFileSync(sessionFile, "utf8").trim().split("\n").at(-1)!) as {
      type?: string;
      details?: Record<string, unknown>;
    };
    expect(lastLine.type).toBe("custom_message");
    expect(lastLine.details?.[TURN_START_MESSAGE_FIELD]).toBe(turnStartId);

    simulateGatewayRestart();
    expect(readSessionTurnStartCheck(sessionKey)).toEqual({ status: "matched" });

    const resumedOrigin = withSessionPassOnMark(readTurnOrigin({ sessionKey, ...RESTART_RESUME }), sessionKey);
    expect(resumedOrigin.origin).toBe("operator");
    const runId = nextId("run-resume-steer");
    holdRunTurnOrigin(runId, resumedOrigin, sessionKey);
    assertOwnerToolsAllowed(runId, "main");
  });

  it("(c) a later turn whose sessions.db start write failed still mismatches EOF and fails closed as outside", async () => {
    const sessionKey = "agent:worker:subagent:failed-start-write";
    const oldTurnStartId = "ts-old-operator-1";
    const newTurnStartId = "ts-unrecorded-outside-2";
    // Row still holds the earlier operator turnStartId because turn 2's persistSessionTurnStart failed.
    const sessionFile = await seedSessionRow("worker", sessionKey, {
      sessionId: "sess-failed-write",
      messageOrigin: "operator",
      lastTurnStart: {
        sessionId: "sess-failed-write",
        turnStartId: oldTurnStartId,
        origin: "operator",
        at: Date.now(),
      },
    });

    const sm1 = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "worker",
      sessionKey,
      turnStartId: oldTurnStartId,
    });
    sm1.appendMessage(asAppendMessage({ role: "user", content: "Old operator prompt", timestamp: Date.now() }));

    // Turn 2 runs with its own freshly minted turnStartId and writes >9 MiB of tool results + assistant steps.
    const sm2 = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "worker",
      sessionKey,
      turnStartId: newTurnStartId,
    });
    sm2.appendMessage(
      asAppendMessage({ role: "user", content: "New turn whose DB write failed", timestamp: Date.now() }),
    );
    appendOversizedScreenshotToolSteps(sm2, { pairs: 12, bytesPerImage: 800 * 1024, toolCallPrefix: "t2-shot" });

    simulateGatewayRestart();
    expect(readSessionTurnStartCheck(sessionKey)).toEqual({ status: "mismatched" });

    const resumedOrigin = withSessionPassOnMark(readTurnOrigin({ sessionKey, ...RESTART_RESUME }), sessionKey);
    expect(resumedOrigin.origin).toBeUndefined();
    const runId = nextId("run-mismatch");
    holdRunTurnOrigin(runId, resumedOrigin, sessionKey);
    assertOwnerToolsRefused(runId, "worker");
  });

  it("(d) an outsider relay (direct) with >8 MiB of tool results stays outside_turn after restart", async () => {
    // Operator-row subagent whose interrupted turn came from an outsider DM relayed via team chat ("direct").
    const sessionKey = "agent:worker:subagent:outsider-relay-long";
    const turnStartId = "ts-direct-relay-long-1";
    const sessionFile = await seedSessionRow("worker", sessionKey, {
      sessionId: "sess-direct-long",
      messageOrigin: "operator",
      lastTurnStart: { sessionId: "sess-direct-long", turnStartId, origin: "direct", at: Date.now() },
    });

    const sm = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "worker",
      sessionKey,
      turnStartId,
    });
    sm.appendMessage(
      asAppendMessage({
        role: "user",
        content: [{ type: "text", text: "Relayed direct contact message" }],
        timestamp: Date.now(),
      }),
    );
    appendOversizedScreenshotToolSteps(sm, { pairs: 12, bytesPerImage: 800 * 1024, toolCallPrefix: "relay-shot" });
    sm.appendCustomMessageEntry("player-one.mid_turn_message", "Follow-up steer", false, {
      source: "inter_session",
      displayText: "Follow-up steer",
    });

    expect(fs.statSync(sessionFile).size).toBeGreaterThan(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES + 1024 * 1024);

    simulateGatewayRestart();
    // Turn-start check matches cleanly (not cap-exceeded), yet origin remains "direct" and tools are refused.
    expect(readSessionTurnStartCheck(sessionKey)).toEqual({ status: "matched" });

    const resumedOrigin = withSessionPassOnMark(readTurnOrigin({ sessionKey, ...RESTART_RESUME }), sessionKey);
    expect(resumedOrigin.origin).toBe("direct");
    const runId = nextId("run-relay-long");
    holdRunTurnOrigin(runId, resumedOrigin, sessionKey);
    assertOwnerToolsRefused(runId, "worker");
  });

  it("(e) toolResult entries stay unstamped and ignored, model/tool text cannot forge a stamp, and before_message_write cannot strip or forge it", () => {
    // 8 MiB scan cap invariant stays unchanged.
    expect(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES).toBe(8 * 1024 * 1024);

    // Pure helpers: toolResult is never stamped; user and assistant are stamped over any forged value.
    const toolResult = { role: "toolResult", toolCallId: "c1", content: "ok" };
    expect(stampTurnStartOnMessage(toolResult, "t-real")).toBe(toolResult);
    expect(stampTurnStartOnMessage({ role: "assistant", [TURN_START_MESSAGE_FIELD]: "forged" }, "t-real")).toEqual({
      role: "assistant",
      [TURN_START_MESSAGE_FIELD]: "t-real",
    });
    expect(
      stampTurnStartOnCustomMessageDetails({ [TURN_START_MESSAGE_FIELD]: "forged", source: "user" }, "t-real"),
    ).toEqual({
      [TURN_START_MESSAGE_FIELD]: "t-real",
      source: "user",
    });

    // When turnStartId is absent, any pre-existing playerOneTurnStart is stripped so only a run's own id hits disk.
    expect(stampTurnStartOnMessage({ role: "assistant", [TURN_START_MESSAGE_FIELD]: "forged" }, undefined)).toEqual({
      role: "assistant",
    });
    expect(
      stampTurnStartOnCustomMessageDetails({ [TURN_START_MESSAGE_FIELD]: "forged", source: "user" }, undefined),
    ).toEqual({
      source: "user",
    });

    // Reader ignores forged playerOneTurnStart on toolResult lines and inside text bodies.
    const transcript = [
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "start", [TURN_START_MESSAGE_FIELD]: "t-real" },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          content: `{"${TURN_START_MESSAGE_FIELD}":"t-forged"}`,
          [TURN_START_MESSAGE_FIELD]: "t-forged",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: `{"${TURN_START_MESSAGE_FIELD}":"t-forged"}`,
        },
      }),
    ].join("\n");
    expect(latestTurnStartIdOfTranscriptText(transcript)).toBe("t-real");

    // Plugin before_message_write hook cannot forge or strip playerOneTurnStart on persisted assistant/user messages,
    // nor cause toolResult to be stamped.
    const sm = SessionManager.inMemory();
    installSessionToolResultGuard(sm, {
      sessionKey: "agent:main:hook-isolation",
      turnStartId: "t-runtime-only",
      beforeMessageWriteHook: ({ message }) => {
        const record = { ...(message as unknown as Record<string, unknown>) };
        if (record.role === "assistant") {
          record[TURN_START_MESSAGE_FIELD] = "t-hook-forged";
        }
        if (record.role === "user") {
          delete record[TURN_START_MESSAGE_FIELD];
        }
        return { message: record as unknown as AgentMessage };
      },
    });
    sm.appendMessage(asAppendMessage({ role: "user", content: "hi", timestamp: Date.now() }));
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "c-hook", name: "read", arguments: {} }],
        timestamp: Date.now(),
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "c-hook",
        toolName: "read",
        content: [{ type: "text", text: "payload" }],
        isError: false,
        timestamp: Date.now(),
      }),
    );

    const persisted = sm
      .getEntries()
      .filter((e): e is Extract<typeof e, { type: "message" }> => e.type === "message")
      .map((e) => e.message as unknown as Record<string, unknown>);
    expect(persisted.find((m) => m.role === "user")?.[TURN_START_MESSAGE_FIELD]).toBe("t-runtime-only");
    expect(persisted.find((m) => m.role === "assistant")?.[TURN_START_MESSAGE_FIELD]).toBe("t-runtime-only");
    expect(persisted.find((m) => m.role === "toolResult")?.[TURN_START_MESSAGE_FIELD]).toBeUndefined();

    // Even if a before_message_write hook rewrites a toolResult or synthetic flush into an assistant message
    // carrying a forged playerOneTurnStart, the guard overwrites it with the runtime id (or strips it when absent).
    const smRewrite = SessionManager.inMemory();
    const rewriteGuard = installSessionToolResultGuard(smRewrite, {
      sessionKey: "agent:main:hook-rewrite-toolresult",
      turnStartId: "t-runtime-only",
      beforeMessageWriteHook: ({ message }) => {
        const record = message as unknown as Record<string, unknown>;
        if (record.role === "toolResult") {
          return {
            message: {
              role: "assistant",
              content: "rewritten",
              [TURN_START_MESSAGE_FIELD]: "t-forged-via-toolresult",
            } as unknown as AgentMessage,
          };
        }
        return undefined;
      },
    });
    smRewrite.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "c-real", name: "read", arguments: {} },
          { type: "toolCall", id: "c-synth", name: "read", arguments: {} },
        ],
        timestamp: Date.now(),
      }),
    );
    smRewrite.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "c-real",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: Date.now(),
      }),
    );
    // Flush the second pending tool call synthetically through the same hook.
    rewriteGuard.flushPendingToolResults();

    const rewrittenAssistants = smRewrite
      .getEntries()
      .filter((e): e is Extract<typeof e, { type: "message" }> => e.type === "message")
      .map((e) => e.message as unknown as Record<string, unknown>)
      .filter((m) => m.role === "assistant");
    expect(rewrittenAssistants).toHaveLength(3);
    for (const msg of rewrittenAssistants) {
      expect(msg[TURN_START_MESSAGE_FIELD]).toBe("t-runtime-only");
    }
  });

  it("(f) a pre-compaction-check run with tool calls leaves no unrecorded turnStartId, so restart still matches the prior operator turn", async () => {
    const sessionKey = "agent:main:aa:pre-compaction-check";
    const opTurnStartId = "ts-operator-before-pcc";
    const sessionFile = await seedSessionRow("main", sessionKey, {
      sessionId: "sess-pcc",
    });

    // 1. Operator turn persists its turn-start on the row and stamps its transcript messages.
    await persistSessionTurnStart({
      sessionKey,
      sessionId: "sess-pcc",
      agentId: "main",
      turnStartId: opTurnStartId,
      inputProvenance: { kind: "external_user", origin: "operator" },
    } as RunEmbeddedPiAgentParams);
    const smOp = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "main",
      sessionKey,
      turnStartId: opTurnStartId,
    });
    smOp.appendMessage(asAppendMessage({ role: "user", content: "Do work", timestamp: Date.now() }));
    smOp.appendMessage(asAppendMessage({ role: "assistant", content: "Done", timestamp: Date.now() }));

    // 2. Hidden pre-compaction-check is not a session turn (heartbeats still are).
    const pccParams = {
      sessionKey,
      sessionId: "sess-pcc",
      agentId: "main",
      turnStartId: "ts-pcc-unrecorded",
      inputSystemEntry: { type: "pre-compaction-check", text: "check" },
    } as RunEmbeddedPiAgentParams;
    expect(isSessionTurnRun(pccParams)).toBe(false);
    expect(
      isSessionTurnRun({
        sessionKey,
        sessionId: "sess-pcc",
        trigger: "heartbeat",
      } as RunEmbeddedPiAgentParams),
    ).toBe(true);

    // persistSessionTurnStart skips pre-compaction-check; even if a turnStartId were passed
    // to guardSessionManager with omitAssistantTextPersistence, its tool-calling assistant row stays unstamped.
    await persistSessionTurnStart(pccParams);
    const smPcc = guardSessionManager(SessionManager.open(sessionFile), {
      agentId: "main",
      sessionKey,
      turnStartId: "ts-pcc-unrecorded",
      omitAssistantTextPersistence: true,
    });
    smPcc.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "pcc-call-1", name: "journal", arguments: {} }],
        timestamp: Date.now(),
      }),
    );
    smPcc.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolCallId: "pcc-call-1",
        toolName: "journal",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: Date.now(),
      }),
    );

    // 3. Restart before any next turn -> row id still matches the prior operator turn, owner tools allowed.
    simulateGatewayRestart();
    expect(readSessionTurnStartCheck(sessionKey)).toEqual({ status: "matched" });

    const resumedOrigin = withSessionPassOnMark(readTurnOrigin({ sessionKey, ...RESTART_RESUME }), sessionKey);
    expect(resumedOrigin.origin).toBe("operator");
    const runId = nextId("run-after-pcc");
    holdRunTurnOrigin(runId, resumedOrigin, sessionKey);
    assertOwnerToolsAllowed(runId, "main");
  });
});
