/**
 * A phone call with a chat of its own has a key like a browser voice chat's, so the key cannot say who spoke. The row
 * can: a caller's words are stored after the caller block `buildCallerTurn` writes, and a page of history carries that
 * block's label in its place. Search and history name that row a caller on the phone and fence it, never the
 * operator's. A call after the owner's PIN is stored the same way.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { historyMessageSpeaker } from "../agents/tools/sessions-history-format.js";
import { buildInboundUserContextPrefix } from "../auto-reply/reply/inbound-meta.js";
import { readHistoryPage } from "../gateway/chat-history-index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { buildReadonlyItems } from "../sharing/readonly/snapshot-build.js";
import { buildCallerTurn } from "../voice/telephony/caller-turn.js";
import { chatRowSpeaker } from "./chat-row-speaker.js";
import { isOperatorMessage, messageSpeakerKind, userSpeakerLabel } from "./message-speaker.js";

const CALL_CHAT = "agent:main:voice:call-1";
const CHANNEL_CHAT = "agent:main:telegram:direct:12345";
const NUMBER = "+15550001111";
const WORDS = "Quarterly report, please";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-caller-speaker-"));
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The row as it is stored, and as a page of history hands it to every reader. */
function storedAndPaged(text: string): { stored: Record<string, unknown>; paged: Record<string, unknown> } {
  const stored = { role: "user", content: [{ type: "text", text }], timestamp: "2026-06-01T10:00:00.000Z" };
  const file = path.join(dir, "chat.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ id: "m1", parentId: null, type: "message", message: stored })}\n`);
  const { messages } = readHistoryPage("call-session", file, { limit: 10 });
  expect(messages).toHaveLength(1);
  return { stored, paged: messages[0] as Record<string, unknown> };
}

function caller(from?: string) {
  return storedAndPaged(buildCallerTurn({ words: WORDS, ...(from ? { from } : {}) }).body);
}

function inSearch(sessionKey: string, message: unknown) {
  return chatRowSpeaker({
    sessionKey,
    docType: "session_message",
    role: "user",
    publicChat: false,
    indexedKind: messageSpeakerKind(message),
  });
}

describe("a phone caller's row in a call's own chat", () => {
  it.each([
    ["with a number", NUMBER, `Caller (${NUMBER}), on the phone`],
    ["with the number withheld", undefined, "Caller, on the phone"],
  ])("is the caller's, stored and in a page of history, %s", (_case, from, label) => {
    const { stored, paged } = caller(from);
    // The page holds the words alone, with no caller block.
    expect(paged.content).toEqual([{ type: "text", text: WORDS }]);
    for (const row of [stored, paged]) {
      expect(messageSpeakerKind(row)).toBe("phone_caller");
      expect(userSpeakerLabel(row)).toBe(label);
      expect(isOperatorMessage(row)).toBe(false);
      expect(historyMessageSpeaker(row, CALL_CHAT)).toEqual({ label, untrusted: true });
      expect(inSearch(CALL_CHAT, row)).toMatchObject({
        kind: "phone_caller",
        label: "a caller on the phone",
        untrusted: true,
      });
    }
  });

  it("shows no number in a read-only copy", () => {
    const { items } = buildReadonlyItems(
      [caller(NUMBER).paged],
      { agentMessages: "show", agentName: "Ada" },
      { mask: (text) => text, agentNameOf: (id) => id },
    );
    expect(JSON.stringify(items)).toContain("A caller");
    expect(JSON.stringify(items)).toContain(WORDS);
    expect(JSON.stringify(items)).not.toContain("5550001111");
  });

  it("leaves the operator's own words in a voice chat as the operator's", () => {
    const { paged } = storedAndPaged(WORDS);
    expect(messageSpeakerKind(paged)).toBe("operator");
    expect(historyMessageSpeaker(paged, CALL_CHAT)).toEqual({ label: "User", untrusted: false });
    expect(inSearch(CALL_CHAT, paged)).toMatchObject({ kind: "operator", untrusted: false });
  });
});

describe("a channel contact whose name is Caller", () => {
  it("is that channel's external sender, with the channel and the id", () => {
    const prefix = buildInboundUserContextPrefix({ SenderName: "Caller", SenderE164: NUMBER });
    const { paged } = storedAndPaged(`${prefix}\n\n${WORDS}`);
    expect(paged.senderLabel).toBe(`Caller (${NUMBER})`);
    expect(inSearch(CHANNEL_CHAT, paged)).toMatchObject({
      kind: "external",
      channel: "telegram",
      identity: "12345",
      untrusted: true,
    });
    expect(historyMessageSpeaker(paged, CHANNEL_CHAT)).toEqual({
      label: "External sender via telegram 12345",
      untrusted: true,
    });
  });
});
