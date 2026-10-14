import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
import { APPENDED_WITHOUT_RUN_FIELD } from "../../../sessions/appended-without-run.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { closeInterruptedTurnIfNeeded, INTERRUPTED_TURN_CLOSER_TEXT } from "./interrupted-turn.js";

let tmpDir: string;

async function createTmpDir(): Promise<string> {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "interrupted-turn-test-"));
  return tmpDir;
}

afterEach(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeAssistant(text: string, timestamp: number) {
  return makeAgentAssistantMessage({
    content: [{ type: "text", text }],
    timestamp,
  });
}

function appendSystemEntryMessage(sm: SessionManager, text: string, timestamp: number) {
  sm.appendMessage({
    role: "user",
    content: `[system] ${text}`,
    timestamp,
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "gateway-restart",
      severity: "warn",
      forwardToModel: true,
    },
  } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
}

/**
 * A voice chunk as `chat.appendMessage` with `startTurn=false` writes it: an
 * ordinary user row carrying the appended-without-run mark. The field name
 * comes from the shared constant, so the two sides cannot drift.
 */
function appendVoiceChunkMessage(sm: SessionManager, text: string, timestamp: number) {
  sm.appendMessage({
    role: "user",
    content: text,
    timestamp,
    [APPENDED_WITHOUT_RUN_FIELD]: true,
  } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
}

function userTexts(sm: SessionManager): string[] {
  const messages = sm.buildSessionContext().messages as Array<{
    role?: string;
    content?: unknown;
  }>;
  return messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
}

async function createCompletedTurnSession(): Promise<SessionManager> {
  const dir = await createTmpDir();
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  sm.appendMessage(makeAssistant("hi there", 2));
  return sm;
}

function leafText(sm: SessionManager): string {
  const leaf = sm.getLeafEntry();
  if (leaf?.type !== "message") {
    return "";
  }
  const content = (leaf.message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => (block as { text?: string }).text ?? "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

describe("closeInterruptedTurnIfNeeded", () => {
  it("closes a dangling user turn with an assistant notice instead of dropping it", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    const leaf = sm.getLeafEntry();
    expect(leaf?.type).toBe("message");
    expect(leaf?.type === "message" && leaf.message.role).toBe("assistant");
    expect(leafText(sm)).toBe(INTERRUPTED_TURN_CLOSER_TEXT);

    // The interrupted user message stays in the model context, followed by the closer.
    const contextMessages = sm.buildSessionContext().messages as Array<{
      role?: string;
      content?: unknown;
    }>;
    const roles = contextMessages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "user", "assistant"]);
    expect(JSON.stringify(contextMessages[2].content)).toContain("do it");
  });

  it("keeps forwarded system entries on the chain without a closer when the turn completed", async () => {
    const sm = await createCompletedTurnSession();
    appendSystemEntryMessage(sm, "The gateway restarted.", 3);
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
  });

  it("closes the turn when system entries sit on top of a dangling user message", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendSystemEntryMessage(sm, "The gateway restarted.", 4);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    // Chain order is preserved: dangling user message, system entry, closer.
    const branch = sm.getBranch();
    const tail = branch.slice(-3);
    expect(tail[0].type === "message" && tail[0].message.role).toBe("user");
    expect(
      JSON.stringify(tail[0].type === "message" ? (tail[0].message as { content?: unknown }).content : ""),
    ).toContain("do it");
    expect(
      tail[1].type === "message" && (tail[1].message as unknown as Record<string, unknown>).playerOneSystem,
    ).toBeTruthy();
    expect(tail[2].type === "message" && tail[2].message.role).toBe("assistant");
    expect(leafText(sm)).toBe(INTERRUPTED_TURN_CLOSER_TEXT);
  });

  it("leaves streamed voice chunks alone: appended-without-run messages are not a dangling turn", async () => {
    const sm = await createCompletedTurnSession();
    appendVoiceChunkMessage(sm, "chunk-0000 text", 3);
    appendVoiceChunkMessage(sm, "chunk-0001 text", 4);
    appendVoiceChunkMessage(sm, "chunk-0002 text", 5);
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);

    // The final chunk starts the run, so the runner appends it as an ordinary
    // user message. The model must see one unbroken dictated sentence.
    sm.appendMessage({ role: "user", content: "chunk-0003-final text", timestamp: 6 });
    const contextMessages = sm.buildSessionContext().messages as Array<{ role?: string }>;
    expect(contextMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "user", "user"]);
    expect(userTexts(sm).slice(1)).toEqual([
      JSON.stringify("chunk-0000 text"),
      JSON.stringify("chunk-0001 text"),
      JSON.stringify("chunk-0002 text"),
      JSON.stringify("chunk-0003-final text"),
    ]);
    expect(JSON.stringify(contextMessages)).not.toContain(INTERRUPTED_TURN_CLOSER_TEXT);
  });

  it("still closes a genuinely interrupted turn that streamed voice chunks were appended on top of", async () => {
    const sm = await createCompletedTurnSession();
    // A real run input that no reply ever answered (the gateway restarted).
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendVoiceChunkMessage(sm, "chunk-0000 text", 4);
    appendVoiceChunkMessage(sm, "chunk-0001 text", 5);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    // The session tree is append-only and appendMessage only ever writes a
    // child of the leaf, so the closer lands at the end. Branching back to slot
    // it in behind "do it" would drop the chunks from the chain, which is the
    // defect this module was written to stop (see its header).
    expect(leafText(sm)).toBe(INTERRUPTED_TURN_CLOSER_TEXT);
    const contextMessages = sm.buildSessionContext().messages as Array<{ role?: string }>;
    expect(contextMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "user", "assistant"]);
    expect(userTexts(sm).slice(1)).toEqual([
      JSON.stringify("do it"),
      JSON.stringify("chunk-0000 text"),
      JSON.stringify("chunk-0001 text"),
    ]);
  });

  it("closes a dangling turn that only appended-without-run rows follow, once, not once per chunk", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendVoiceChunkMessage(sm, "chunk-0000 text", 4);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);
    // Second call at the next run start: the closer now answers the chain.
    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    const closers = (sm.buildSessionContext().messages as Array<{ content?: unknown }>).filter((m) =>
      JSON.stringify(m.content).includes(INTERRUPTED_TURN_CLOSER_TEXT),
    );
    expect(closers).toHaveLength(1);
  });

  it("is a no-op when the previous turn has an assistant reply", async () => {
    const sm = await createCompletedTurnSession();
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
  });
});
