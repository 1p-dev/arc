import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it } from "vitest";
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
    openclawSystem: {
      type: "gateway-restart",
      severity: "warn",
      forwardToModel: true,
    },
  } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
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
      JSON.stringify(
        tail[0].type === "message" ? (tail[0].message as { content?: unknown }).content : "",
      ),
    ).toContain("do it");
    expect(
      tail[1].type === "message" &&
        (tail[1].message as unknown as Record<string, unknown>).openclawSystem,
    ).toBeTruthy();
    expect(tail[2].type === "message" && tail[2].message.role).toBe("assistant");
    expect(leafText(sm)).toBe(INTERRUPTED_TURN_CLOSER_TEXT);
  });

  it("is a no-op when the previous turn has an assistant reply", async () => {
    const sm = await createCompletedTurnSession();
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
  });
});
