import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { redactTeamChatMessage } from "./team-chat/runtime-thread.js";
import { createSessionsHistoryTool } from "./tools/sessions-history-tool.js";

/**
 * The two surfaces the 0.3.198 shakedown compared, over the controls it planted.
 *
 * Transport is a teammate delivery (`redactTeamChatMessage`); storage is the
 * read path (`sessions_history`). Both call the one shared dictionary in
 * `logging/redact.ts`, and this suite drives the REAL tools rather than that
 * function, because the finding was about the two surfaces disagreeing and the
 * only honest way to read that is to run both.
 *
 * The tenant's own composition is the third assertion: a message is redacted on
 * delivery and then read back out of the transcript, so the read path sees the
 * DELIVERED bytes, not the original. That is where `password=shakedown0006password`
 * became `password=shaked…word` in flight and `password=***` at rest.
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
async function readBack(stored: string): Promise<string> {
  const tool = createSessionsHistoryTool({
    agentSessionKey: "agent:ops:subagent:redaction-surfaces",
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

describe("team-chat delivery and sessions_history redact the same shapes", () => {
  it.each(CONTROLS)("$name is redacted on both surfaces", async ({ text, secret }) => {
    const delivered = redactTeamChatMessage(text);
    expect(delivered.redacted).toBe(true);
    expect(delivered.text).not.toContain(secret);

    const stored = await readBack(text);
    expect(stored).not.toContain(secret);
  });

  it.each(CONTROLS)("$name reads back byte-identical to what was delivered", async ({ text }) => {
    // The notice is delivery's own addition and is not part of the message.
    const delivered = redactTeamChatMessage(text).text.replace(
      "\n\n[Notice: sensitive content redacted before delivery.]",
      "",
    );
    // The tenant's composition: the transcript holds the DELIVERED bytes, and
    // the read path redacts those again.
    expect(await readBack(delivered)).toBe(delivered);
    // And reading the original directly gives the same answer.
    expect(await readBack(text)).toBe(delivered);
  });

  it("leaves an ordinary message untouched on both surfaces, with no notice", async () => {
    const text = "verdict 2.1 passed, the vault reference vault:{551135d4-2242-404e-a29a-f1f1659c6446} is intact";
    const delivered = redactTeamChatMessage(text);
    expect(delivered.redacted).toBe(false);
    expect(delivered.text).toBe(text);
    expect(await readBack(text)).toBe(text);
  });
});
