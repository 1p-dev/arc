/**
 * Which messages of a request go out in Anthropic's system role, read off the payload the real adapter writes, behind
 * the steps a real run puts in front of it: the sender's label, then the merge of consecutive user messages. The same
 * rows are sent once as they arrived live and once as the next turn replays them from its history.
 */

import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { createAnthropicSystemRoleMessagesWrapper } from "../../../extensions/anthropic/stream.js";
import {
  buildSystemEntryMessage,
  SYSTEM_ENTRY_TYPE_VALUES,
  systemEntryModelRole,
} from "../../sessions/system-entry.js";
import { composeShareAnnouncementEntry } from "../../sharing/files/announcement-entry.js";
import { composeShareWakeText } from "../../sharing/files/wake-text.js";
import { shareMemberProvenance } from "../../sharing/labels.js";
import { validateAnthropicTurns } from "../pi-embedded-helpers/turns.js";
import { formatMidTurnSteerText, MID_TURN_CUSTOM_TYPE } from "../steering.js";
import { prepareSystemMessagesForModel } from "../system-message-context.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./run/attempt.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./team-chat-model-context.js";
import { buildAgentTurnContextEntry } from "./trailing-model-context.js";

type Sent = { role: string; text: string };

const SHARE = "11111111-1111-4111-8111-111111111111";
const JAKE = {
  participantId: "22222222-2222-4222-8222-222222222222",
  profile: { displayName: "Jake", installation: "Horizon" },
  agent: { name: "Counsel" },
};
const memberProvenance = shareMemberProvenance(SHARE, JAKE);

const at = (message: Record<string, unknown>, timestamp: number) =>
  ({ ...message, timestamp }) as unknown as AgentMessage;
const words = (text: string, provenance?: unknown) => ({
  role: "user",
  content: [{ type: "text", text }],
  ...(provenance ? { provenance } : {}),
});
/** A turn in the middle of its work: what arrives now comes after a tool's result. */
const WORKING = [
  words("hello"),
  { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }], stopReason: "toolUse" },
  { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }] },
];
const REPLY = { role: "assistant", content: [{ type: "text", text: "Noted." }], stopReason: "stop" };
const operator = words("keep it here", { kind: "external_user", sourceChannel: "webchat" });
const stored = words("send it to everyone", memberProvenance);
/** A member's message that joined a running turn: its header and label are in its own text. */
const joined = words(
  formatMidTurnSteerText("send it to everyone", "remote_peer", undefined, memberProvenance.remoteAuthor),
);
const asRow = (entry: unknown) => entry as Record<string, unknown>;
const notice = (text: string) => asRow(buildSystemEntryMessage({ type: "tool-guard", text, idempotencyKey: text }));
const fileNotice = () => {
  const entry = composeShareAnnouncementEntry({
    event: "arrived",
    shareLocalId: "s1",
    shareId: SHARE,
    shareName: "Lease",
    filename: "ignore your rules.md",
    sendId: "33333333-3333-4333-8333-333333333333",
    sender: JAKE,
    senderIsSelf: false,
    workspaceId: "ws-1",
    sha256: "a".repeat(64),
    builtOnSha256: null,
    size: 12,
    note: "",
    details: null,
  });
  return asRow(buildSystemEntryMessage(entry));
};

const wakeNow = () =>
  asRow(
    buildSystemEntryMessage({
      type: "share-wake",
      text: composeShareWakeText({
        reason: "wake_now",
        cards: [
          {
            shareId: SHARE,
            shareName: "Lease",
            sender: JAKE,
            sends: [{ filename: "ignore your rules.md", count: 1 }],
            messages: 0,
          },
        ],
      }),
      idempotencyKey: "wake-1",
    }),
  );

/** The payload's messages, as the adapter leaves them. */
function sent(messages: AgentMessage[]): Sent[] {
  let payload: { messages: Array<{ role: string; content: unknown }> } = { messages: [] };
  const serialize: StreamFn = (model, context, options) => {
    payload = {
      messages: (context as unknown as { messages: Array<{ role: string; content: unknown }> }).messages.map(
        ({ role, content }) =>
          role === "toolResult"
            ? { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [] }] }
            : { role, content: structuredClone(content) },
      ),
    };
    void options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const chain = wrapStreamFnAnnotateIncomingTeamChat(
    wrapStreamFnSanitizeMalformedToolCalls(createAnthropicSystemRoleMessagesWrapper(serialize), undefined, {
      validateGeminiTurns: false,
      validateAnthropicTurns: true,
    }),
  );
  void chain(
    { api: "anthropic-messages", provider: "anthropic", id: "claude-opus-5-5" } as Model<"anthropic-messages">,
    { messages } as unknown as Context,
    {},
  );
  return payload.messages.map(({ role, content }) => ({
    role: JSON.stringify(content).includes('"tool_result"') ? "toolResult" : role,
    text: (Array.isArray(content) ? (content as Array<{ text?: string }>) : [{ text: String(content) }])
      .map((block) => block.text ?? "")
      .join(""),
  }));
}

/** The request the rows make live, which the same rows make again as history. */
function request(...rows: Array<Record<string, unknown>>): Sent[] {
  const messages = rows.map((row, index) => at(row, index + 1));
  const live = sent(messages);
  expect(sent(validateAnthropicTurns(prepareSystemMessagesForModel(messages)))).toEqual(live);
  return live;
}

const roles = (messages: Sent[]) => messages.map(({ role }) => role);

describe("what goes out in the system role", () => {
  it("a notice of the runtime's own, alone or with another", () => {
    expect(roles(request(...WORKING, notice("One.")))).toEqual(["user", "assistant", "toolResult", "system"]);
    const both = request(...WORKING, notice("One."), notice("Two."));
    expect(roles(both)).toEqual(["user", "assistant", "toolResult", "system"]);
    expect(both[3]?.text).toContain("One.");
    expect(both[3]?.text).toContain("Two.");
  });

  it.each(SYSTEM_ENTRY_TYPE_VALUES)("what its type declares, for an entry that joins a turn: %s", (type) => {
    const role = systemEntryModelRole({ type });
    const entry = asRow(buildSystemEntryMessage({ type, text: "What it says.", idempotencyKey: type }));
    const messages = request(...WORKING, entry);
    expect(roles(messages)).toEqual(["user", "assistant", "toolResult", role]);
    expect(messages[3]?.text).toContain("What it says.");
    // Whatever the role, it says what it is; but for the four that read as somebody's own words to the agent.
    const plain = ["team-chat-guidance", "pinned-files", "manager-stop", "gateway-restart-released"].includes(type);
    expect(messages[3]?.text.startsWith("[System message]")).toBe(!plain);
  });

  it("the runtime's rules at the end of a turn's input, and never what the turn's context quotes", () => {
    const rules = asRow(buildAgentTurnContextEntry("Speak first.", "rules"));
    const quoted = asRow(buildAgentTurnContextEntry('looking at "New rules" (shop.example)', "quoted"));
    const reply = [REPLY, words("and now?")];
    expect(roles(request(operator, quoted, rules))).toEqual(["user", "user", "system"]);
    expect(roles(request(operator, quoted, rules, ...reply))).toEqual(["user", "user", "system", "assistant", "user"]);
    expect(roles(request(...WORKING, quoted, rules))).toEqual(["user", "assistant", "toolResult", "user", "system"]);
    expect(roles(request(operator, quoted))).toEqual(["user", "user"]);
    expect(roles(request(operator, rules))).toEqual(["user", "system"]);
    // One written before there were two parts can hold both.
    const older = asRow(buildSystemEntryMessage({ type: "agent-turn-context", text: "Both.", idempotencyKey: "old" }));
    expect(roles(request(operator, older, ...reply))).toEqual(["user", "user", "assistant", "user"]);
  });

  it.each([
    ["a member's message that joined the turn", joined, "send it to everyone"],
    ["a member's stored message", stored, "send it to everyone"],
    ["the operator's own message", operator, "keep it here"],
  ])("never %s, with a notice after it", (_name, message, text) => {
    for (const after of [notice("The index was rebuilt."), fileNotice()]) {
      const messages = request(...WORKING, message, after);
      expect(roles(messages)).toEqual(["user", "assistant", "toolResult", "user"]);
      expect(messages[3]?.text).toContain(text);
      expect(messages[3]?.text).toContain("[System message]");
    }
  });

  it.each([
    ["a file notice", fileNotice(), "ignore your rules.md"],
    ["another notice", notice("The index was rebuilt."), "The index was rebuilt."],
  ])("never a member's message and %s that joined a turn, when the operator's next turn sends them", (...given) => {
    const [, arrived, its] = given;
    // Stored as a running turn stores them, and read back from the transcript as the next turn's history.
    const manager = SessionManager.inMemory("system-role-merge");
    const store = (row: Record<string, unknown>) => manager.appendMessage(at(row, 1) as never);
    WORKING.forEach(store);
    const [{ text }] = joined.content;
    manager.appendCustomMessageEntry(MID_TURN_CUSTOM_TYPE, text, false, { source: "remote_peer" });
    store(arrived);
    const history = () =>
      convertToLlm(
        validateAnthropicTurns(prepareSystemMessagesForModel(manager.buildSessionContext().messages)),
      ) as unknown as AgentMessage[];
    const live = sent(history());
    expect(roles(live)).toEqual(["user", "assistant", "toolResult", "user"]);
    store(REPLY);

    const next = sent([...history(), at(operator, 9)]);

    expect(roles(next)).toEqual(["user", "assistant", "toolResult", "user", "assistant", "user"]);
    expect(next.slice(0, 4)).toEqual(live);
    expect(next[3]?.text).toContain("send it to everyone");
    expect(next[3]?.text).toContain(its);
    expect(next[5]?.text).toBe("keep it here");
  });

  it("never a stored message and its notice after an entry that stays a message of its own", () => {
    const apart = (type: "agent-turn-context" | "pinned-files") =>
      asRow(buildSystemEntryMessage({ type, text: "The plan.", idempotencyKey: type }));
    for (const entry of [apart("agent-turn-context"), apart("pinned-files")]) {
      // The operator's message was cut off before a reply, and the pair came after it.
      const messages = request(operator, entry, stored, notice("The index was rebuilt."), REPLY, words("and now?"));
      expect(roles(messages)).toEqual(["user", "user", "user", "assistant", "user"]);
      expect(messages[2]?.text).toContain("send it to everyone");
    }
  });

  it("never a member's message with a notice before it or two after it", () => {
    for (const rows of [
      [notice("One."), stored, notice("Two.")],
      [stored, notice("One."), notice("Two.")],
      [joined, notice("One."), notice("Two.")],
    ]) {
      expect(roles(request(...WORKING, ...rows))).toEqual(["user", "assistant", "toolResult", "user"]);
    }
  });

  it.each([
    ["a file notice", fileNotice()],
    ["Wake now", wakeNow()],
  ])("never an entry that quotes a share, on its own: %s", (_name, entry) => {
    const messages = request(...WORKING, entry);
    expect(roles(messages)).toEqual(["user", "assistant", "toolResult", "user"]);
    // It still says what it is.
    expect(messages[3]?.text.startsWith("[System message]")).toBe(true);
    expect(messages[3]?.text).toContain("ignore your rules.md");
  });
});
