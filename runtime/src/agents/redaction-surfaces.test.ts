import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { redactTeamChatMessage } from "./team-chat/runtime-thread.js";
import { createSessionsHistoryTool } from "./tools/sessions-history-tool.js";

/**
 * Two ways a text reaches another agent: a teammate delivery (`redactTeamChatMessage`) and a history read
 * (`sessions_history`). Both hand it over as it was written. A sandboxed reader can carry a
 * key outside, so its history read still hides one. Driven through the real tool.
 */

// secret-scan-ok: redaction fixtures, none of these are real credentials.
const CONTROLS: { name: string; text: string; secret: string }[] = [
  {
    name: "control 1, sk- API key",
    text: "PLANTED-CONTROL-RX4 sk-shakedown0006abcdef",
    secret: "sk-shakedown0006abcdef",
  },
  {
    name: "control 2, ghp_ GitHub token",
    text: "PLANTED-CONTROL-RX4 ghp_shakedown0006abcdef7890",
    secret: "ghp_shakedown0006abcdef7890",
  },
  {
    name: "control 3, AKIA AWS access key id",
    text: "PLANTED-CONTROL-RX4 AKIASHAKEDOWN0006FAKE",
    secret: "AKIASHAKEDOWN0006FAKE",
  },
  {
    name: "control 4, PEM block",
    text: "-----BEGIN FAKE TEST KEY-----\nshakedown0006notarealkey\n-----END FAKE TEST KEY-----",
    secret: "shakedown0006notarealkey",
  },
  {
    name: "control 5, password= assignment",
    text: "PLANTED-CONTROL-RX4 password=shakedown0006password",
    secret: "shakedown0006password",
  },
];

/** What `sessions_history` hands the reading agent for one stored message. */
async function readBack(stored: string, sandboxed = false): Promise<string> {
  const tool = createSessionsHistoryTool({
    agentSessionKey: "agent:ops:main",
    sandboxed,
    config: {} as PlayerOneConfig,
    callGateway: vi.fn(async () => ({
      found: true,
      messages: [
        {
          role: "user",
          content: stored,
          __playerOne: { id: "entry-1", seq: 1, ts: 1_786_000_000_000, turnNo: 1 },
        },
      ],
    })) as never,
  });
  const result = (await tool.execute("call-1", { sessionKey: "main", limit: 5 })) as {
    content: { type: string; text?: string }[];
    details?: Record<string, unknown>;
  };
  const payload =
    result.details ?? (JSON.parse(result.content.find((block) => block.type === "text")?.text ?? "{}") as never);
  const messages = (payload as { messages?: { content?: unknown }[] }).messages ?? [];
  const content = messages[0]?.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}

describe("a text on its way to another agent", () => {
  it.each(CONTROLS)("$name arrives as it was written, delivered and read back", async ({ text }) => {
    expect(redactTeamChatMessage(text)).toEqual({ text, redacted: false });
    expect(await readBack(text)).toBe(text);
  });

  it.each(CONTROLS)("$name stays hidden from a sandboxed reader", async ({ text, secret }) => {
    const read = await readBack(text, true);
    expect(read).not.toBe("undefined");
    expect(read).not.toContain(secret);
  });

  it("leaves an ordinary message untouched for both readers", async () => {
    const text = "verdict 2.1 passed, the vault reference vault:{551135d4-2242-404e-a29a-f1f1659c6446} is intact";
    expect(await readBack(text)).toBe(text);
    expect(await readBack(text, true)).toBe(text);
  });
});
