import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeInterruptedTurnIfNeeded } from "../agents/pi-embedded-runner/run/interrupted-turn.js";
import { isAgentTurnContextMessage, prepareSystemMessagesForModel } from "../agents/system-message-context.js";
import { readLatestSessionUsageFromTranscript, readSessionMessages } from "../gateway/session-utils.fs.js";
import { isOperatorDeviceEntry, readLastSidekickStates, SIDEKICK_ENTRY_TYPE } from "../infra/sidekick-session-lines.js";
import { isAppendedWithoutRunMessage } from "../sessions/appended-without-run.js";
import { isExternalUserConversationalMessage, readStampedTurnNo } from "../sessions/external-user-input.js";
import { isAssistantMessageHidden, stripMessageDisplayMetadata } from "../sessions/message-display.js";
import { isTypedSystemEntry, readSystemEntryType } from "../sessions/system-entry-reader.js";
import { isTeamChatGuidanceSystemEntry } from "../sessions/team-chat.js";
import { isMidTurnMessageCustomType, readDisplayedMidTurnText } from "../sessions/transcript-records.js";
import { LEGACY_CUSTOM_TYPES, LEGACY_TRANSCRIPT_KEYS, LEGACY_TRANSCRIPT_ONLY_PROVIDER } from "./legacy-names.js";

/**
 * Transcript rows an older build wrote keep their old keys and customTypes on
 * disk; this build writes the new ones (operator ruling 45). Every reader an
 * old chat depends on takes a row in either spelling and reads it the same way,
 * so each check below reads the old row and, where it matters, compares it
 * with the same row in the new spelling.
 */

const SYSTEM = { type: "abort", severity: "warn", rollupKey: "interrupted-turn" };

function oldSystemRow(system: Record<string, unknown> = SYSTEM): Record<string, unknown> {
  return {
    role: "user",
    content: [{ type: "text", text: "[system] The run was interrupted." }],
    timestamp: 1,
    [LEGACY_TRANSCRIPT_KEYS.system]: system,
  };
}

function newSystemRow(system: Record<string, unknown> = SYSTEM): Record<string, unknown> {
  return {
    role: "user",
    content: [{ type: "text", text: "[system] The run was interrupted." }],
    timestamp: 1,
    playerOneSystem: system,
  };
}

describe("an older build's system entry", () => {
  it("is a system entry to every reader that classifies one", () => {
    const row = oldSystemRow();
    expect(isTypedSystemEntry(row)).toBe(true);
    expect(readSystemEntryType(row)).toBe("abort");
    expect(isExternalUserConversationalMessage(row)).toBe(false);
    expect(isAgentTurnContextMessage(oldSystemRow({ type: "agent-turn-context" }))).toBe(true);
    expect(isTeamChatGuidanceSystemEntry(oldSystemRow({ type: "team-chat-guidance" }))).toBe(true);
    expect(isOperatorDeviceEntry(oldSystemRow({ type: SIDEKICK_ENTRY_TYPE, data: {} }))).toBe(true);
  });

  it("reaches the model exactly as the same entry in the new spelling does", () => {
    const [fromOld] = prepareSystemMessagesForModel([oldSystemRow() as unknown as AgentMessage]);
    const [fromNew] = prepareSystemMessagesForModel([newSystemRow() as unknown as AgentMessage]);
    expect(fromOld).toEqual(fromNew);
    expect(fromOld).not.toHaveProperty(LEGACY_TRANSCRIPT_KEYS.system);
    expect((fromOld as { provenance?: { kind?: string } }).provenance?.kind).toBe("internal_system");
    // Converting again changes nothing: the old key is gone with the new one.
    expect(prepareSystemMessagesForModel([fromOld])).toEqual([fromOld]);
  });

  it("keeps an old Sidekick line out of a stranger's turn and keyed to its computer", () => {
    // The line type and rollup prefix an older build wrote, before Sidekick.
    const row = oldSystemRow({ type: "rider-mode-changed", rollupKey: "rider-mode:node-1", data: { line: "up" } });
    expect(isOperatorDeviceEntry(row)).toBe(true);
    expect(readLastSidekickStates([row]).get("node-1")).toEqual({ line: "up", down: false });
  });

  it("lets the new key win when a row carries both", () => {
    const row = { ...oldSystemRow({ type: "compaction" }), playerOneSystem: SYSTEM };
    expect(readSystemEntryType(row)).toBe("abort");
  });

  it("is not a dangling turn when a chat resumes", () => {
    const entries = new Map<string, { type: "message"; id: string; parentId?: string; message: unknown }>([
      ["a1", { type: "message", id: "a1", message: { role: "assistant", content: "Done." } }],
      ["s1", { type: "message", id: "s1", parentId: "a1", message: oldSystemRow() }],
      [
        "u1",
        {
          type: "message",
          id: "u1",
          parentId: "s1",
          message: { role: "user", content: "chunk", [LEGACY_TRANSCRIPT_KEYS.appendedWithoutRun]: true },
        },
      ],
    ]);
    const appendMessage = vi.fn();
    const manager = {
      getLeafEntry: () => entries.get("u1"),
      getEntry: (id: string) => entries.get(id),
      appendMessage,
    } as unknown as Parameters<typeof closeInterruptedTurnIfNeeded>[0];
    expect(closeInterruptedTurnIfNeeded(manager)).toBe(false);
    expect(appendMessage).not.toHaveBeenCalled();
  });
});

describe("an older build's other transcript keys and customTypes", () => {
  it("reads the turn stamp at each level it is written", () => {
    const turn = LEGACY_TRANSCRIPT_KEYS.turn;
    expect(readStampedTurnNo({ role: "user", [turn]: 4 })).toBe(4);
    expect(readStampedTurnNo({ type: "message", message: { role: "user", [turn]: 5 } })).toBe(5);
    expect(readStampedTurnNo({ type: "custom_message", details: { [turn]: 6 } })).toBe(6);
    expect(readStampedTurnNo({ role: "user", [turn]: 4, playerOneTurn: 7 })).toBe(7);
  });

  it("reads display policy and the appended-without-run mark", () => {
    const hidden = { role: "assistant", content: [], [LEGACY_TRANSCRIPT_KEYS.display]: { hidden: true } };
    expect(isAssistantMessageHidden(hidden)).toBe(true);
    expect(stripMessageDisplayMetadata(hidden as unknown as AgentMessage)).not.toHaveProperty(
      LEGACY_TRANSCRIPT_KEYS.display,
    );
    expect(isAppendedWithoutRunMessage({ role: "user", [LEGACY_TRANSCRIPT_KEYS.appendedWithoutRun]: true })).toBe(true);
    expect(isAppendedWithoutRunMessage({ role: "user", [LEGACY_TRANSCRIPT_KEYS.appendedWithoutRun]: "yes" })).toBe(
      false,
    );
  });

  it("reads a message sent mid-turn", () => {
    const row = {
      type: "custom_message",
      customType: LEGACY_CUSTOM_TYPES.midTurnMessage,
      details: { displayText: "and one more thing" },
    };
    expect(isMidTurnMessageCustomType(row.customType)).toBe(true);
    expect(readDisplayedMidTurnText(row)).toBe("and one more thing");
    for (const near of ["openclaw.mid_turn_messages", "easy.mid_turn_message", "openclaw"]) {
      expect(isMidTurnMessageCustomType(near), near).toBe(false);
    }
  });
});

describe("an older build's chat, read for its history", () => {
  let dir = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-transcript-readers-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("surfaces system entries and mid-turn messages as the current build's do", () => {
    const sessionId = "legacy-session";
    const lines = [
      { type: "session", version: 3, id: sessionId, easySessionVersion: 1 },
      { type: "message", id: "m1", message: { role: "user", content: "Hello", [LEGACY_TRANSCRIPT_KEYS.turn]: 1 } },
      { type: "message", id: "m2", message: oldSystemRow() },
      {
        type: "custom_message",
        id: "m3",
        customType: LEGACY_CUSTOM_TYPES.midTurnMessage,
        content: "and one more thing",
        details: { displayText: "and one more thing" },
        timestamp: "2026-10-01T00:00:00.000Z",
      },
    ];
    fs.writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
      "utf-8",
    );
    const messages = readSessionMessages(sessionId, path.join(dir, "sessions.json")) as Array<{
      role: string;
      content: unknown;
      __playerOne?: { kind?: string; system?: { type?: string } };
    }>;
    expect(messages).toHaveLength(3);
    expect(messages[1].__playerOne?.kind).toBe("system");
    expect(messages[1].__playerOne?.system?.type).toBe("abort");
    expect(messages[2].role).toBe("user");
    expect(messages[2].content).toBe("and one more thing");
  });

  it("takes the chat's model from its last model reply, past an old delivery mirror", () => {
    const sessionId = "legacy-mirror";
    const lines = [
      { type: "session", version: 3, id: sessionId },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: { input: 10, output: 5 },
          content: "Sent.",
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          provider: LEGACY_TRANSCRIPT_ONLY_PROVIDER,
          model: "delivery-mirror",
          content: "Sent to Slack.",
        },
      },
    ];
    fs.writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join("\n"),
      "utf-8",
    );
    const snapshot = readLatestSessionUsageFromTranscript(sessionId, path.join(dir, "sessions.json"));
    expect(snapshot?.modelProvider).toBe("anthropic");
    expect(snapshot?.model).toBe("claude-opus-5-5");
  });
});
