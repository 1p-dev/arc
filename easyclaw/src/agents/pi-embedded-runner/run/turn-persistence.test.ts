import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { observeTurnPersistence } from "./turn-persistence.js";

type PersistableMessage = Parameters<SessionManager["appendMessage"]>[0];
type MessageEndEvent = Extract<AgentEvent, { type: "message_end" }>;
type AgentEventListener = (event: AgentEvent) => void;

function createSessionHarness() {
  let listener: AgentEventListener | undefined;
  return {
    session: {
      agent: {
        subscribe: vi.fn((next: AgentEventListener) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        }),
      },
    } as unknown as Parameters<typeof observeTurnPersistence>[0]["session"],
    emitMessageEnd(message: PersistableMessage) {
      listener?.({ type: "message_end", message } as MessageEndEvent);
    },
  };
}

const tempDirs: string[] = [];

function createFileBackedManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-turn-persistence-"));
  tempDirs.push(dir);
  const sessionFile = path.join(dir, "session.jsonl");
  const sessionManager = guardSessionManager(SessionManager.open(sessionFile), {
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  });
  return { sessionFile, sessionManager };
}

function userMessage(text: string): PersistableMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as PersistableMessage;
}

function errorAssistant(): PersistableMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    stopReason: "error",
    errorMessage: "provider failed",
    timestamp: Date.now(),
  } as PersistableMessage;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("observeTurnPersistence", () => {
  it("waits for an assistant flush on a fresh guarded transcript", () => {
    const { sessionFile, sessionManager } = createFileBackedManager();
    const harness = createSessionHarness();
    const onTurnPersisted = vi.fn();
    observeTurnPersistence({ session: harness.session, sessionManager, onTurnPersisted });
    const original = userMessage("task");

    sessionManager.appendMessage(original);

    expect(onTurnPersisted).not.toHaveBeenCalled();
    expect(fs.existsSync(sessionFile)).toBe(false);
    const storedUser = sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user");
    expect(storedUser?.type).toBe("message");
    if (storedUser?.type === "message") {
      expect(storedUser.message).not.toBe(original);
      expect(storedUser.message).toMatchObject({
        provenance: { kind: "inter_session", sourceTool: "sessions_send" },
      });
    }

    sessionManager.appendMessage(errorAssistant());

    expect(onTurnPersisted).toHaveBeenCalledOnce();
    expect(fs.existsSync(sessionFile)).toBe(true);
    const reopened = SessionManager.open(sessionFile);
    expect(
      reopened
        .getEntries()
        .some((entry) => entry.type === "message" && entry.message.role === "user"),
    ).toBe(true);
  });

  it("signals immediately when an existing assistant makes the user append flushable", () => {
    const { sessionManager } = createFileBackedManager();
    sessionManager.appendMessage(errorAssistant());
    const harness = createSessionHarness();
    const onTurnPersisted = vi.fn();
    observeTurnPersistence({ session: harness.session, sessionManager, onTurnPersisted });

    sessionManager.appendMessage(userMessage("next task"));

    expect(onTurnPersisted).toHaveBeenCalledOnce();
  });

  it("waits for the required trailing input in a multi-message turn", () => {
    const { sessionManager } = createFileBackedManager();
    sessionManager.appendMessage(errorAssistant());
    const harness = createSessionHarness();
    const onTurnPersisted = vi.fn();
    observeTurnPersistence({
      session: harness.session,
      sessionManager,
      onTurnPersisted,
      requiredUserMessageIdempotencyKey: "delivery-1:team-chat-guidance",
    });

    sessionManager.appendMessage(userMessage("visible teammate message"));
    expect(onTurnPersisted).not.toHaveBeenCalled();

    sessionManager.appendMessage({
      ...(userMessage("hidden guidance") as unknown as Record<string, unknown>),
      idempotencyKey: "delivery-1:team-chat-guidance",
    } as unknown as PersistableMessage);

    expect(onTurnPersisted).toHaveBeenCalledOnce();
  });

  it("does not signal when no actionable user message is appended", () => {
    const { sessionManager } = createFileBackedManager();
    const harness = createSessionHarness();
    const onTurnPersisted = vi.fn();
    observeTurnPersistence({ session: harness.session, sessionManager, onTurnPersisted });

    sessionManager.appendMessage(errorAssistant());

    expect(onTurnPersisted).not.toHaveBeenCalled();
  });

  it("waits only for delayed writes announced by synchronous core events", async () => {
    const { sessionManager } = createFileBackedManager();
    const harness = createSessionHarness();
    const onTurnPersisted = vi.fn();
    const observer = observeTurnPersistence({
      session: harness.session,
      sessionManager,
      onTurnPersisted,
    });
    const user = userMessage("delayed task");
    const assistant = errorAssistant();
    harness.emitMessageEnd(user);
    harness.emitMessageEnd(assistant);

    const drained = observer.waitForPromptWrites();
    expect(onTurnPersisted).not.toHaveBeenCalled();
    sessionManager.appendMessage(user);
    await Promise.resolve();
    expect(onTurnPersisted).not.toHaveBeenCalled();
    sessionManager.appendMessage(assistant);
    await drained;

    expect(onTurnPersisted).toHaveBeenCalledOnce();
  });

  it("does not await retry or compaction work after the expected writes", async () => {
    const { sessionManager } = createFileBackedManager();
    const harness = createSessionHarness();
    const observer = observeTurnPersistence({
      session: harness.session,
      sessionManager,
      onTurnPersisted: vi.fn(),
    });
    const user = userMessage("task");
    const assistant = errorAssistant();
    harness.emitMessageEnd(user);
    harness.emitMessageEnd(assistant);
    sessionManager.appendMessage(user);
    sessionManager.appendMessage(assistant);

    await expect(observer.waitForPromptWrites()).resolves.toBeUndefined();
  });
});
