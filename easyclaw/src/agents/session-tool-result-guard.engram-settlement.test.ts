import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerEngramCoreBridge } from "../engram/adapter-registry.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

type AppendMessage = Parameters<SessionManager["appendMessage"]>[0];

function append(sm: SessionManager, message: AgentMessage): void {
  sm.appendMessage(message as AppendMessage);
}

describe("Engram completion result persistence", () => {
  it("settles a fault only after preserving the completion tool result", async () => {
    const completionText = JSON.stringify({
      result: { status: "faulted", message: "unsafe memory contract" },
    });
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-engram-settlement-"));
    let sessionFile: string | undefined;
    const settlePersistedSleepCompletion = vi.fn(async () => {
      expect(sessionFile).toBeTruthy();
      expect(fs.readFileSync(sessionFile!, "utf8")).toContain(completionText);
      return true;
    });
    const unregister = registerEngramCoreBridge({
      settlePersistedSleepCompletion,
    } as never);
    try {
      const sessionKey = "agent:engram:sleep:legal-memory:run-1";
      const sm = guardSessionManager(SessionManager.create(process.cwd(), sessionDir), {
        agentId: "engram",
        sessionKey,
      });
      sessionFile = sm.getSessionFile();
      append(sm, {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "complete-1",
            name: "memory_system_sleep_complete",
            arguments: { error: "unsafe memory contract" },
          },
        ],
      } as unknown as AgentMessage);
      append(sm, {
        role: "toolResult",
        toolCallId: "complete-1",
        toolName: "memory_system_sleep_complete",
        content: [{ type: "text", text: completionText }],
        isError: false,
        timestamp: Date.now(),
      } as AgentMessage);

      await vi.waitFor(() => {
        expect(settlePersistedSleepCompletion).toHaveBeenCalledWith({
          agentId: "engram",
          sessionKey,
        });
      });
      const persisted = sm
        .getEntries()
        .filter((entry) => entry.type === "message")
        .map((entry) => (entry as { message: AgentMessage }).message)
        .find((message) => message.role === "toolResult") as Extract<
        AgentMessage,
        { role: "toolResult" }
      >;
      expect(persisted.content).toEqual([{ type: "text", text: completionText }]);
    } finally {
      unregister();
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it("ignores ordinary Engram tool results", async () => {
    const settlePersistedSleepCompletion = vi.fn(async () => true);
    const unregister = registerEngramCoreBridge({
      settlePersistedSleepCompletion,
    } as never);
    try {
      const sm = guardSessionManager(SessionManager.inMemory(), {
        agentId: "engram",
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
      });
      append(sm, {
        role: "assistant",
        content: [
          { type: "toolCall", id: "read-1", name: "workspace_read_file", arguments: {} },
        ],
      } as AgentMessage);
      append(sm, {
        role: "toolResult",
        toolCallId: "read-1",
        toolName: "workspace_read_file",
        content: [{ type: "text", text: "memory" }],
        isError: false,
        timestamp: Date.now(),
      } as AgentMessage);

      await Promise.resolve();
      expect(settlePersistedSleepCompletion).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
