import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { hideAssistantMessageForInternalTurn } from "../sessions/message-display.js";
import { formatModelSwitchEvent } from "../sessions/settings-change.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { validateAnthropicTurns } from "./pi-embedded-helpers/turns.js";
import {
  __testing as abortPersistenceTesting,
  persistPendingChatAbortToSessionManager,
  queuePendingChatAbortPersistence,
} from "./pi-embedded-runner/chat-abort-persistence.js";
import { __testing as abortRecordTesting } from "./session-abort-record.js";
import { dropFailedAssistantTurns } from "./session-transcript-repair.js";
import {
  finalizeSystemMessagesForModel,
  prepareSystemMessagesForModel,
  SYSTEM_ENTRY_WIRE_STAMP,
  SYSTEM_MESSAGE_MODEL_EXPLANATION,
  SYSTEM_MESSAGE_MODEL_PREFIX,
  TEAM_CHAT_GUIDANCE_WIRE_STAMP,
} from "./system-message-context.js";

function systemMessage(params: {
  text: string;
  role?: "user" | "assistant";
  forwardToModel?: boolean;
  type?:
    | "mode-change"
    | "system-notice"
    | "team-chat-guidance"
    | "exec-approval"
    | "permission-request"
    | "gateway-restart-released"
    | "rate-limit";
  data?: Record<string, unknown>;
  rollupKey?: string;
  modelContextLimit?: number;
}): AgentMessage {
  const role = params.role ?? "user";
  return {
    role,
    content: role === "assistant" ? [{ type: "text", text: params.text }] : params.text,
    timestamp: 1,
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: params.type ?? "system-notice",
      severity: "info",
      forwardToModel: params.forwardToModel ?? true,
      ...(params.data ? { data: params.data } : {}),
      ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
      ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
    },
  } as unknown as AgentMessage;
}

function messageText(message: AgentMessage): string {
  const content = (message as unknown as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((block): block is { type: "text"; text: string } =>
      Boolean(
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
      ),
    )
    .map((block) => block.text)
    .join("\n");
}

function hiddenInternalAssistant(text: string): AgentMessage {
  return hideAssistantMessageForInternalTurn({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: 1,
  } as AgentMessage);
}

describe("system message model context", () => {
  it("keeps legacy false entries and labels every system message", () => {
    const ordinary = { role: "user", content: "operator message", timestamp: 2 } as AgentMessage;
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({ text: "[system] First notice", forwardToModel: false }),
        ordinary,
        systemMessage({ text: "Second notice" }),
      ]),
    );

    expect(result).toHaveLength(3);
    expect(result[0]?.role).toBe("user");
    expect(result[0]).not.toHaveProperty("playerOneSystem");
    expect(messageText(result[0])).toBe(
      `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\nFirst notice`,
    );
    expect(result[1]).toBe(ordinary);
    expect(messageText(result[2])).toBe(`${SYSTEM_MESSAGE_MODEL_PREFIX}\n\nSecond notice`);
  });

  it("presents team-chat guidance as plain user-role prose", () => {
    const [result] = finalizeSystemMessagesForModel([
      systemMessage({
        type: "team-chat-guidance",
        text: "[system] Use teammate to reply to me. I and anyone watching this chat will see it.",
      }),
    ]);

    expect(result?.role).toBe("user");
    expect(messageText(result)).toBe("Use teammate to reply to me. I and anyone watching this chat will see it.");
    expect(messageText(result)).not.toContain("[System message]");
    expect(messageText(result)).not.toContain("[system]");
    expect(result).toHaveProperty(SYSTEM_ENTRY_WIRE_STAMP, true);
    expect(result).toHaveProperty(TEAM_CHAT_GUIDANCE_WIRE_STAMP, true);
  });

  // A release from the restart-loop pause quotes its releaser's words, so, like a manager's stop, it reaches the
  // model as what it is and is never stamped for a provider seam to promote to the operator-authority role.
  it("presents a restart-loop release as plain user-role prose, never stamped", () => {
    const [result] = finalizeSystemMessagesForModel([
      systemMessage({
        type: "gateway-restart-released",
        text: "This is a gateway-restart-released notice from Arc's runtime. A session above you released you.",
      }),
    ]);

    expect(result?.role).toBe("user");
    expect(messageText(result)).toContain("gateway-restart-released notice from Arc's runtime");
    expect(messageText(result)).not.toContain("[System message]");
    expect(result).not.toHaveProperty(SYSTEM_ENTRY_WIRE_STAMP);
  });

  it("omits the duplicate voice-interruption entry from model context", () => {
    const callerTurn = {
      role: "user",
      content: '[[e:voice-interrupt]] The user interrupted while you were saying: "One moment."\n\nPlease continue.',
      timestamp: 2,
    } as AgentMessage;
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: 'Caller interrupted the assistant while it was saying: "One moment."',
        data: { source: "voice", event: "interrupted" },
      }),
      callerTurn,
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(callerTurn);
    expect(messageText(result[0])).toContain("[[e:voice-interrupt]]");
    expect(messageText(result[0])).not.toContain(SYSTEM_MESSAGE_MODEL_PREFIX);
  });

  // private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, decision 9: under a
  // permission mode the card's request and resolution entries are the card's
  // alone; the follow-up with the outcome still reaches the model.
  it("omits an approval card's own entries under a permission mode, and keeps the outcome", () => {
    const outcome = systemMessage({
      type: "exec-approval",
      text: "An approved command has finished. Do not run it again.",
      data: { source: "exec-approval", event: "completed" },
    });
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({
          type: "exec-approval",
          text: "Command approval requested: true",
          data: { source: "exec-approval", event: "requested", cardOnly: true },
        }),
        systemMessage({
          type: "exec-approval",
          text: "Command approved once: true",
          data: { source: "exec-approval", event: "resolved", cardOnly: true },
        }),
        outcome,
      ]),
    );

    expect(result).toHaveLength(1);
    expect(messageText(result[0])).toContain("An approved command has finished.");
  });

  // Section 9: a permission request's card is the operator's; the agent has
  // its one-line pending result and gets the answer as its own turn.
  it("omits a permission request's card, and keeps the answer", () => {
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({
          type: "permission-request",
          text: "Nova asks to let Helper use Everything. The operator answers on the card.",
          data: { source: "permission-request", event: "requested", cardOnly: true },
        }),
        systemMessage({
          type: "permission-request",
          text: "The operator approved your request: Helper can now use Everything. Continue the task.",
          data: { source: "permission-request", event: "approved" },
        }),
      ]),
    );

    expect(result).toHaveLength(1);
    expect(messageText(result[0])).toContain("Helper can now use Everything");
  });

  it("omits why an outside contact's message failed, and keeps a failure the chat itself shows", () => {
    const failure = (text: string, data: Record<string, unknown>) =>
      systemMessage({ type: "rate-limit", text, data: { runId: "run-1", ...data } });
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([failure("for the owner", { cardOnly: true }), failure("in the web chat", {})]),
    );

    expect(result).toHaveLength(1);
    expect(messageText(result[0])).toContain("in the web chat");
  });

  it("keeps an approval card's entries without a permission mode", () => {
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({
          type: "exec-approval",
          text: "Command approval requested: true",
          data: { source: "exec-approval", event: "requested" },
        }),
      ]),
    );

    expect(result).toHaveLength(1);
  });

  it("converts legacy assistant-role system entries into user context", () => {
    const [result] = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([systemMessage({ text: "[Response interrupted by user]", role: "assistant" })]),
    );

    expect(result?.role).toBe("user");
    expect(result).not.toHaveProperty("api");
    expect(messageText(result)).toContain("[Response interrupted by user]");
  });

  // The request's history IS the transcript: it changes only by delete, rewind
  // or compaction, never because a later entry arrived. Until 2026-08-27 an
  // entry with a rollupKey and a modelContextLimit had its older copies removed
  // from the MIDDLE of this array while the transcript kept them, which lost the
  // model content the operator could still see and moved the provider's cache
  // prefix on every arrival. These four tests previously asserted the removal.
  it("keeps every keyed entry the transcript holds, whatever limit it carries", () => {
    const ordinary = { role: "user", content: "operator message", timestamp: 2 } as AgentMessage;

    const result = finalizeSystemMessagesForModel([
      systemMessage({ text: "Old configured state", rollupKey: "custom:state" }),
      systemMessage({ text: "Old audit event", rollupKey: "custom:audit" }),
      systemMessage({ text: "Unkeyed notice" }),
      ordinary,
      systemMessage({
        text: "Latest configured state",
        rollupKey: "custom:state",
        modelContextLimit: 1,
      }),
      systemMessage({ text: "Latest audit event", rollupKey: "custom:audit" }),
    ]);
    const texts = result.map(messageText);

    expect(result).toHaveLength(6);
    // The limit no longer removes the older copy -- it is display grouping only.
    expect(texts.some((text) => text.includes("Old configured state"))).toBe(true);
    expect(texts.some((text) => text.includes("Old audit event"))).toBe(true);
    expect(texts.some((text) => text.includes("Latest audit event"))).toBe(true);
    expect(texts.some((text) => text.includes("Unkeyed notice"))).toBe(true);
    expect(texts.some((text) => text.includes("Latest configured state"))).toBe(true);
    expect(result[3]).toBe(ordinary);
  });

  it("keeps every legacy voice and speak-back state, not just the newest", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({ text: "Old Speak-back state", rollupKey: "mode:speak-back" }),
      systemMessage({ text: "Old voice start", rollupKey: "voice:call-started" }),
      systemMessage({ text: "Old voice end", rollupKey: "voice:call-ended" }),
      systemMessage({ text: "Latest Speak-back state", rollupKey: "mode:speak-back" }),
      systemMessage({ text: "Latest voice start", rollupKey: "voice:call-started" }),
      systemMessage({ text: "Latest voice end", rollupKey: "voice:call-ended" }),
    ]);
    const texts = result.map(messageText);

    expect(result).toHaveLength(6);
    for (const kept of [
      "Old Speak-back state",
      "Old voice start",
      "Old voice end",
      "Latest Speak-back state",
      "Latest voice start",
      "Latest voice end",
    ]) {
      expect(texts.some((text) => text.includes(kept))).toBe(true);
    }
  });

  it("keeps the hidden assistant paired with an earlier voice start", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: "Earlier voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Earlier hidden prime reply"),
      systemMessage({
        text: "Current voice end",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
    ]);

    // Removing a superseded entry used to take its paired hidden assistant with
    // it, widening the divergence to a pair. Both now survive.
    expect(result).toHaveLength(3);
    expect(messageText(result[0])).toContain("Earlier voice start");
    expect(messageText(result[1])).toBe("Earlier hidden prime reply");
    expect(messageText(result[2])).toContain("Current voice end");
  });

  it("keeps both hidden assistants when two voice starts are in history", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: "Earlier voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Earlier hidden prime reply"),
      systemMessage({
        text: "Current voice start",
        rollupKey: "voice:call-state",
        modelContextLimit: 1,
      }),
      hiddenInternalAssistant("Current hidden prime reply"),
    ]);

    expect(result).toHaveLength(4);
    expect(messageText(result[2])).toContain("Current voice start");
    expect(messageText(result[3])).toBe("Current hidden prime reply");
    expect(result[3]).not.toHaveProperty("playerOneDisplay");
  });

  // The defect this reversal exists for, stated as the fixture that measured it.
  // Before: a second arrival removed the first from the middle, so the array the
  // model saw diverged from the previous turn's at the elided position and the
  // cache prefix moved from there. After: the model-bound array is the
  // transcript, so turn N's array is a strict PREFIX of turn N+1's.
  it("leaves the model-bound array a strict prefix of itself across an arrival", () => {
    const reminder = (n: number): AgentMessage =>
      systemMessage({
        text: `Reminder ${n}`,
        rollupKey: "memory:conversation-reminder",
        modelContextLimit: 1,
      });

    // A transcript only ever grows at the END, so the turn-N history is a
    // literal prefix of the turn-N+1 history. The claim under test is that the
    // adapter PRESERVES that property -- the roll-up used to break it by
    // removing the earlier reminder from the middle.
    const turnN: AgentMessage[] = [
      { role: "user", content: "question 0", timestamp: 0 } as AgentMessage,
      reminder(1),
      { role: "user", content: "question 1", timestamp: 1 } as AgentMessage,
      { role: "user", content: "question 2", timestamp: 2 } as AgentMessage,
    ];
    const turnNPlus1: AgentMessage[] = [
      ...turnN,
      reminder(2),
      { role: "user", content: "question 3", timestamp: 3 } as AgentMessage,
    ];

    const beforeArrival = prepareSystemMessagesForModel(turnN);
    const afterArrival = prepareSystemMessagesForModel(turnNPlus1);

    // Nothing was taken out of the middle: every message of the earlier array is
    // still at the same index, so the cached prefix survives the arrival.
    expect(afterArrival.length).toBeGreaterThan(beforeArrival.length);
    for (let index = 0; index < beforeArrival.length; index += 1) {
      expect(messageText(afterArrival[index])).toBe(messageText(beforeArrival[index]));
    }
    const texts = afterArrival.map(messageText);
    expect(texts.some((text) => text.includes("Reminder 1"))).toBe(true);
    expect(texts.some((text) => text.includes("Reminder 2"))).toBe(true);
  });

  // team-chat-guidance is the highest-volume rolled-up kind in the field (58
  // copies on one measured thread), so it is the one where keeping every copy
  // could plausibly confuse an agent about which message it is answering.
  it("keeps every team-chat guidance block with the newest teammate message last", () => {
    const result = finalizeSystemMessagesForModel([
      systemMessage({
        text: "Guidance for message 1",
        type: "team-chat-guidance",
        rollupKey: "team-chat-guidance:thread-1",
        modelContextLimit: 1,
      }),
      { role: "user", content: "teammate message 1", timestamp: 1 } as AgentMessage,
      systemMessage({
        text: "Guidance for message 2",
        type: "team-chat-guidance",
        rollupKey: "team-chat-guidance:thread-1",
        modelContextLimit: 1,
      }),
      { role: "user", content: "teammate message 2", timestamp: 2 } as AgentMessage,
    ]);
    const texts = result.map(messageText);

    expect(result).toHaveLength(4);
    expect(texts.some((text) => text.includes("Guidance for message 1"))).toBe(true);
    expect(texts.some((text) => text.includes("Guidance for message 2"))).toBe(true);
    // Ordering is what makes answering the newest natural: the live half of this
    // claim is the shakedown's team-chat arm, not a unit test.
    expect(texts[texts.length - 1]).toContain("teammate message 2");
    expect(texts.indexOf("teammate message 2")).toBeGreaterThan(
      texts.findIndex((text) => text.includes("Guidance for message 2")),
    );
  });

  it("explains the first surviving message after history limiting", () => {
    const prepared = prepareSystemMessagesForModel([
      systemMessage({ text: "Old notice" }),
      systemMessage({ text: "Surviving notice" }),
    ]);
    const result = finalizeSystemMessagesForModel(prepared.slice(1));

    expect(messageText(result[0])).toBe(
      `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\nSurviving notice`,
    );
  });

  it("repeats the explanation after each compaction boundary", () => {
    const compaction = {
      role: "compactionSummary",
      summary: "Earlier context",
      tokensBefore: 100,
      timestamp: 3,
    } as unknown as AgentMessage;
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        systemMessage({ text: "Before compaction" }),
        systemMessage({ text: "Still before compaction" }),
        compaction,
        systemMessage({ text: "After compaction" }),
        systemMessage({ text: "Still after compaction" }),
      ]),
    );
    const texts = result.filter((message) => message.role === "user").map(messageText);

    expect(texts.filter((text) => text.includes(SYSTEM_MESSAGE_MODEL_EXPLANATION))).toHaveLength(2);
    expect(texts[0]).toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[1]).not.toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[2]).toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(texts[3]).not.toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
  });

  // #888, measured on mai 2026-09-29: pi-coding-agent's session clones the
  // loop's messages before every call (`structuredClone` in its extension
  // runner). The history's entries must still read as entries after it, or an
  // entry written during the run is the first one the per-call sanitiser sees,
  // takes the explanation, and is sent differently when the next run replays it.
  it("keeps the explanation on the history's first entry through the per-call clone", () => {
    const history = prepareSystemMessagesForModel([
      { role: "user", content: "Earlier question", timestamp: 1 } as AgentMessage,
      systemMessage({ text: "Earlier notice" }),
    ]);
    const live = systemMessage({ text: "Written this run" });

    const sent = finalizeSystemMessagesForModel([...structuredClone(history), live]);
    const replayed = finalizeSystemMessagesForModel(structuredClone(prepareSystemMessagesForModel([...history, live])));

    expect(sent.map(messageText)).toEqual(replayed.map(messageText));
    expect(messageText(sent[1])).toContain(SYSTEM_MESSAGE_MODEL_EXPLANATION);
    expect(messageText(sent[2])).toBe(`${SYSTEM_MESSAGE_MODEL_PREFIX}\n\nWritten this run`);
  });

  it("does not reinterpret operator text that resembles the label", () => {
    const message = {
      role: "user",
      content: `${SYSTEM_MESSAGE_MODEL_PREFIX} ordinary operator text`,
      timestamp: 1,
    } as AgentMessage;

    expect(finalizeSystemMessagesForModel([message])).toEqual([message]);
  });

  it("delivers a persisted superseded abort notice to the next turn intact", () => {
    abortPersistenceTesting.reset();
    abortRecordTesting.reset();
    try {
      const persisted: AgentMessage[] = [];
      const sessionManager = {
        appendMessage(message: AgentMessage) {
          persisted.push(message);
          return `msg-${persisted.length}`;
        },
      } as unknown as Pick<SessionManager, "appendMessage">;

      queuePendingChatAbortPersistence({
        runId: "run-ctx-superseded",
        sessionId: "session-ctx-superseded",
        sessionKey: "agent:main:main",
        abortOrigin: "rpc",
        abortReason: "superseded",
      });
      expect(
        persistPendingChatAbortToSessionManager({
          runId: "run-ctx-superseded",
          sessionId: "session-ctx-superseded",
          sessionFile: "/tmp/session-ctx-superseded.jsonl",
          sessionManager,
        }),
      ).toBe(true);

      const abortNotice = persisted[0];
      expect(abortNotice).toBeDefined();
      const newerMessage = { role: "user", content: "Hold on, check status first.", timestamp: 2 } as AgentMessage;
      const prepared = prepareSystemMessagesForModel([
        { role: "user", content: "Earlier prompt", timestamp: 0 } as AgentMessage,
        abortNotice,
        newerMessage,
      ]);

      expect(prepared[1]?.role).toBe("user");
      expect((prepared[1] as unknown as Record<string, unknown>)[SYSTEM_ENTRY_WIRE_STAMP]).toBe(true);

      const survived = dropFailedAssistantTurns(prepared);
      const finalized = finalizeSystemMessagesForModel(survived);
      const noticeText = messageText(finalized[1]);
      expect(noticeText).toContain(SYSTEM_MESSAGE_MODEL_PREFIX);
      expect(noticeText).toContain(
        "[Response interrupted: Replaced by a newer message. " +
          "The turn above was stopped and will not be restarted automatically.]",
      );
      expect(noticeText.toLowerCase()).not.toContain("unfinished");

      const merged = finalizeSystemMessagesForModel(validateAnthropicTurns(survived));
      const mergedText = readAsOneText(merged[0]);
      expect(mergedText).toContain("will not be restarted automatically");
      expect(mergedText.toLowerCase()).not.toContain("unfinished");
      expect(mergedText).toContain("\n\nHold on, check status first.");
    } finally {
      abortPersistenceTesting.reset();
      abortRecordTesting.reset();
    }
  });
});

/**
 * What the model reads of one message: a provider joins its text blocks with
 * nothing between them, after pi-ai has dropped the whitespace-only ones.
 */
function readAsOneText(message: AgentMessage): string {
  const content = (message as unknown as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  return (Array.isArray(content) ? content : [])
    .filter((block): block is { type: "text"; text: string } => (block as { type?: unknown })?.type === "text")
    .filter((block) => block.text.trim().length > 0)
    .map((block) => block.text)
    .join("");
}

/** The request path for a merging provider: history converted, consecutive user turns merged, the payload finalised. */
function sendMerged(messages: AgentMessage[]): AgentMessage[] {
  return finalizeSystemMessagesForModel(validateAnthropicTurns(prepareSystemMessagesForModel(messages)));
}

const user = (text: string, timestamp = 2) => ({ role: "user", content: text, timestamp }) as AgentMessage;

describe("the texts of one message stay apart", () => {
  // Steering round 19 (Opus, chat 56c0fe51): the chat was opened on another model and switched, so the turn carried
  // the switch as a system-events entry, and the ask began with a digit. Merged into one user turn, the model read
  // "...anthropic/claude-opus-5-5.3 wireless headphones..." and lost the "3".
  const switched = () =>
    buildSystemEntryMessage({
      type: "system-events",
      text: `System: [Sat 2026-10-10 13:22:09 BST] ${formatModelSwitchEvent("anthropic/claude-opus-5-5")}`,
      now: 1,
    });
  const ask = "3 wireless headphones to buy under £150, with prices, look it up fresh";

  it("puts the person's ask on a paragraph of its own after the model switch merged before it", () => {
    const sent = sendMerged([switched(), user(ask)]);

    expect(sent).toHaveLength(1);
    const read = readAsOneText(sent[0]);
    expect(read).not.toContain("claude-opus-5-5.3");
    expect(read).toContain("Model switched to anthropic/claude-opus-5-5.\n\n3 wireless headphones");
    // The person's words reach the model as they were sent.
    expect(read.endsWith(`\n\n${ask}`)).toBe(true);
    const blocks = (sent[0] as unknown as { content: Array<{ text: string }> }).content;
    expect(blocks.at(-1)?.text).toBe(ask);
  });

  it("keeps two messages sent in a row apart, and a later entry apart from the ask before it", () => {
    const [steered] = sendMerged([user("I would like to", 1), user("check the diary first")]);
    expect(readAsOneText(steered)).toBe("I would like to\n\ncheck the diary first");

    const [after] = sendMerged([user("2 nights from Friday", 1), systemMessage({ text: "Model switched." })]);
    expect(readAsOneText(after)).toBe(
      `2 nights from Friday\n\n${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\nModel switched.`,
    );
  });

  it("sends the same bytes on the call and on every replay, and leaves a finalised payload as it is", () => {
    const history = [switched(), user(ask)];
    const sent = sendMerged(structuredClone(history));
    const replayed = sendMerged(structuredClone(history));

    expect(JSON.stringify(replayed)).toBe(JSON.stringify(sent));
    expect(JSON.stringify(finalizeSystemMessagesForModel(sent))).toBe(JSON.stringify(sent));
  });

  it("changes nothing where no text block follows another", () => {
    const single = user(ask);
    const picture = { type: "image", data: "AAAA", mimeType: "image/png" };
    const textThenPicture = {
      role: "user",
      content: [{ type: "text", text: "This one" }, picture],
      timestamp: 3,
    } as AgentMessage;
    const reply = {
      role: "assistant",
      content: [
        { type: "text", text: "Searching." },
        { type: "text", text: "Found 3." },
      ],
      timestamp: 4,
    } as unknown as AgentMessage;

    const out = finalizeSystemMessagesForModel([single, textThenPicture, reply]);
    expect(out[0]).toBe(single);
    expect(out[1]).toBe(textThenPicture);
    // The model's own turns are replayed as it wrote them.
    expect(out[2]).toBe(reply);
  });

  it("separates across a block the provider drops, and only once", () => {
    const blank = {
      role: "user",
      content: [
        { type: "text", text: "First" },
        { type: "text", text: "  " },
        { type: "text", text: "3 more" },
      ],
      timestamp: 3,
    } as AgentMessage;
    const ended = {
      role: "user",
      content: [
        { type: "text", text: "First\n" },
        { type: "text", text: "3 more" },
      ],
      timestamp: 3,
    } as AgentMessage;
    const spaced = {
      role: "user",
      content: [
        { type: "text", text: "First\n\n" },
        { type: "text", text: "3 more" },
      ],
      timestamp: 3,
    } as AgentMessage;

    const [a, b, c] = finalizeSystemMessagesForModel([blank, ended, spaced]);
    expect(readAsOneText(a)).toBe("First\n\n3 more");
    expect(readAsOneText(b)).toBe("First\n\n3 more");
    expect(c).toBe(spaced);
  });
});
