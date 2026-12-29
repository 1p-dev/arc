import { describe, expect, it } from "vitest";
import {
  convertToThreadMessages,
  mapRawChatMessages,
  type ThreadMessageLike,
} from "./message-converter";
import { collapseInterruptionNotices } from "./interrupted-turn-rows";
import { ENTRY_TYPES_WITH_NO_CARD } from "./system-entry-visibility";

// A deploy restarts the instance mid-reply. The runtime leaves several rows for
// that one event: the fragment the model had written, a notice from the drain
// ("the installation stopped") and the entry the next boot writes to resume the
// turn ("the runtime restarted"). The chat shows the latest notice and no
// "Stopped attempt" card when the fragment holds nothing to read. The rows below
// have the shapes of a real transcript from mai (2026-11-12).

function wire(seq: number, record: Record<string, unknown>): Record<string, unknown> {
  return { ...record, timestamp: 1794445400000 + seq * 1000, __playerOne: { id: `row-${seq}`, seq } };
}

const user = (seq: number, text: string) => wire(seq, { role: "user", content: text });

const reply = (seq: number, text: string) =>
  wire(seq, { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });

function systemEntry(seq: number, type: string, data: Record<string, unknown> = {}) {
  return wire(seq, {
    role: "user",
    content: `[system] ${type} ${seq}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type, severity: "warn", forwardToModel: true, data },
  });
}

/** A turn refused by a draining gateway (`modelFailure` on `gateway-restart`). */
function drainRefusalNotice(
  seq: number,
  attempt: {
    drainCause?: "stop" | "restart";
    messageHeld?: boolean;
    nothingRan?: boolean;
  } = {},
  copy: { title?: string; message?: string } = {},
) {
  return systemEntry(seq, "gateway-restart", {
    rawError: "Gateway is draining",
    modelFailure: {
      reason: "gateway_restarting",
      title: copy.title ?? "Arc is stopping",
      message:
        copy.message ??
        "It can't take new messages right now. Nothing is wrong with the model or the account. Send it again when Arc is running.",
      action: { label: "Back to the chat", path: "/" },
      attempts: [
        {
          provider: "sample-provider",
          model: "sample-model",
          error: "Gateway is draining",
          reason: "gateway_restarting",
          ...attempt,
        },
      ],
      availableProviders: [],
    },
  });
}

/** The drain's note, written as the instance stops. */
const stopNotice = (seq: number) => systemEntry(seq, "gateway-restart", { interruptedBy: "stop" });
/** The next boot's entry, which resumes the turn. It carries no cause. */
const restartNotice = (seq: number) => systemEntry(seq, "gateway-restart");

/**
 * The "Response interrupted" badge: the Stop path and the interrupted-turn
 * closer write it as an assistant-role row with an abort marker.
 */
const abortNotice = (seq: number, reason?: string) =>
  wire(seq, {
    role: "assistant",
    content: "[Response interrupted]",
    playerOneSystem: {
      type: "abort",
      severity: "warn",
      forwardToModel: true,
      ...(reason ? { data: { reason } } : { rollupKey: "interrupted-turn" }),
    },
  });

const cutOffCall = { type: "toolCall", id: "call-cut", name: "exec", arguments: { command: "ls" } };
const thinking = { type: "thinking", thinking: "The user wants the files listed.", thinkingSignature: "sig" };

/** An attempt the stop cut off. */
const stopped = (seq: number, content: Record<string, unknown>[], usage?: Record<string, number>) =>
  wire(seq, { role: "assistant", content, stopReason: "aborted", ...(usage ? { usage } : {}) });

function convert(rows: Record<string, unknown>[]): ThreadMessageLike[] {
  return convertToThreadMessages(mapRawChatMessages(rows));
}

type Timeline = Array<{ id: string; custom?: { system?: { data?: Record<string, unknown> } } }>;

function timelineOf(message: ThreadMessageLike | undefined): Timeline {
  const custom = message?.metadata?.custom as { timelineAfter?: Timeline } | undefined;
  return custom?.timelineAfter ?? [];
}

function noticesIn(thread: ThreadMessageLike[]): Timeline {
  return thread.flatMap((message) => timelineOf(message));
}

const failedAttemptsIn = (thread: ThreadMessageLike[]) =>
  thread.filter((message) => message.metadata?.custom?.failedAttempt !== undefined);

describe("interruption notices next to each other", () => {
  it("shows the latest of two, not both", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      restartNotice(4),
      reply(5, "Here they are."),
    ]);

    const notices = noticesIn(thread);
    expect(notices.map((notice) => notice.id)).toEqual(["msg-seq-4"]);
    // The one kept is the boot's entry, which has no cause: the later of the two.
    expect(notices[0]?.custom?.system?.data?.interruptedBy).toBeUndefined();
  });

  it("shows only the last of three", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      restartNotice(4),
      systemEntry(5, "gateway-restart", { recoveryStopped: true }),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-5"]);
  });

  it("collapses passive notices across the family, whatever passive cause each carries", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      systemEntry(3, "gateway-restart", { interruptedBy: "restart" }),
      systemEntry(4, "gateway-restart", { resumedBy: "orphan" }),
      systemEntry(5, "gateway-restart", { resumedBy: "reset" }),
      drainRefusalNotice(6, { drainCause: "restart", nothingRan: true, messageHeld: true }),
      stopNotice(7),
      restartNotice(8),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-8"]);
  });

  it.each([
    [
      "a send-it-again refusal (messageHeld: false)",
      (seq: number) => drainRefusalNotice(seq, { drainCause: "stop", nothingRan: true, messageHeld: false }),
    ],
    [
      "an uncertain-hold refusal (messageHeld absent)",
      (seq: number) => drainRefusalNotice(seq, { drainCause: "restart", nothingRan: true }),
    ],
    [
      "a partway-stopped refusal (nothingRan: false)",
      (seq: number) => drainRefusalNotice(seq, { drainCause: "stop", nothingRan: false }),
    ],
    [
      "a partway-stopped refusal even when messageHeld is true",
      (seq: number) => drainRefusalNotice(seq, { drainCause: "stop", nothingRan: false, messageHeld: true }),
    ],
    [
      "an older drain refusal stored before messageHeld existed",
      (seq: number) => drainRefusalNotice(seq),
    ],
    [
      "a failed automatic resume (resumeFailed: true)",
      (seq: number) => systemEntry(seq, "gateway-restart", { resumeFailed: true, rawError: "Backend unavailable" }),
    ],
    [
      "an automatic-recovery stop (recoveryStopped: true)",
      (seq: number) => systemEntry(seq, "gateway-restart", { restartCount: 4, recoveryStopped: true }),
    ],
    [
      "a second-loop recovery stop (recoveryStopped + loopedAfterRelease)",
      (seq: number) =>
        systemEntry(seq, "gateway-restart", {
          restartCount: 4,
          recoveryStopped: true,
          loopedAfterRelease: true,
        }),
    ],
    [
      "an expired automatic resume (resumeExpired: true)",
      (seq: number) => systemEntry(seq, "gateway-restart", { restartCount: 1, resumeExpired: true }),
    ],
  ])("does not hide %s behind a later restart notice or restart abort badge", (_label, buildCard) => {
    const followedByRestart = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      buildCard(3),
      restartNotice(4),
    ]);
    const followedByAbort = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      buildCard(3),
      abortNotice(4, "gateway_restart"),
    ]);

    expect(noticesIn(followedByRestart).map((notice) => notice.id)).toEqual(["msg-seq-3", "msg-seq-4"]);
    expect(noticesIn(followedByAbort).map((notice) => notice.id)).toEqual(["msg-seq-3", "msg-seq-4"]);
  });

  it("decides from what the card carries, not from its words", () => {
    // Neutral wording on a messageHeld: false refusal still stays visible.
    const actionByData = convert([
      user(1, "list the files"),
      drainRefusalNotice(
        2,
        { drainCause: "stop", nothingRan: true, messageHeld: false },
        { message: "Neutral text with no prompt words." },
      ),
      restartNotice(3),
    ]);
    expect(noticesIn(actionByData).map((notice) => notice.id)).toEqual(["msg-seq-2", "msg-seq-3"]);

    // Prompt-like wording on a messageHeld: true refusal still folds as passive.
    const passiveByData = convert([
      user(1, "list the files"),
      drainRefusalNotice(
        2,
        { drainCause: "restart", nothingRan: true, messageHeld: true },
        { message: "Send it again when Arc is running." },
      ),
      restartNotice(3),
    ]);
    expect(noticesIn(passiveByData).map((notice) => notice.id)).toEqual(["msg-seq-3"]);
  });

  it("keeps two action-asking cards in a row", () => {
    const twoRefusals = convert([
      user(1, "list the files"),
      drainRefusalNotice(2, { drainCause: "stop", nothingRan: true, messageHeld: false }),
      drainRefusalNotice(3, { drainCause: "restart", nothingRan: true }),
    ]);
    const refusalThenFailedResume = convert([
      user(1, "list the files"),
      drainRefusalNotice(2, { drainCause: "stop", nothingRan: true, messageHeld: false }),
      systemEntry(3, "gateway-restart", { resumeFailed: true, rawError: "Backend unavailable" }),
    ]);

    expect(noticesIn(twoRefusals).map((notice) => notice.id)).toEqual(["msg-seq-2", "msg-seq-3"]);
    expect(noticesIn(refusalThenFailedResume).map((notice) => notice.id)).toEqual(["msg-seq-2", "msg-seq-3"]);
  });

  it("folds passive notices as today on either side of a send-it-again card and preserves covered sequence numbers", () => {
    const raw = mapRawChatMessages([
      stopNotice(1),
      restartNotice(2),
      drainRefusalNotice(3, { drainCause: "stop", nothingRan: true, messageHeld: false }),
      stopNotice(4),
      restartNotice(5),
    ]);
    const kept = collapseInterruptionNotices(raw, () => true);

    expect(kept.map((row) => row.transcriptSeqs)).toEqual([[2], [3], [5]]);
    expect(kept[0]?.coveredSeqs).toEqual([1]);
    expect(kept[1]?.coveredSeqs).toBeUndefined();
    expect(kept[2]?.coveredSeqs).toEqual([4]);
  });

  it("does not fold a passive notice before a send-it-again card across it into one after", () => {
    const thread = convert([
      user(1, "list the files"),
      stopNotice(2),
      systemEntry(3, "sidekick-mode-changed"),
      drainRefusalNotice(4, { drainCause: "stop", nothingRan: true, messageHeld: false }),
      systemEntry(5, "sidekick-mode-changed"),
      restartNotice(6),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual([
      "msg-seq-2",
      "msg-seq-3",
      "msg-seq-4",
      "msg-seq-5",
      "msg-seq-6",
    ]);
  });

  it("still lets a boot recovery stop, expired resume, or failed resume overtake earlier passive notices, while staying visible before later ones", () => {
    for (const data of [
      { restartCount: 4, recoveryStopped: true },
      { restartCount: 1, resumeExpired: true },
      { restartCount: 1, resumeFailed: true, rawError: "Backend unavailable" },
    ]) {
      const thread = convert([
        user(1, "list the files"),
        reply(2, "Looking."),
        stopNotice(3),
        restartNotice(4),
        systemEntry(5, "gateway-restart", data),
        stopNotice(6),
        restartNotice(7),
      ]);

      expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-5", "msg-seq-7"]);
    }
  });

  it("keeps a send-it-again card when no conversation row stands above it", () => {
    const thread = convert([
      drainRefusalNotice(1, { drainCause: "stop", nothingRan: true, messageHeld: false }),
      restartNotice(2),
    ]);

    expect(thread.map((message) => message.id)).toEqual(["msg-seq-1", "msg-seq-2"]);
  });

  it("shows both when a message of the conversation sits between them", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      user(4, "are you there?"),
      restartNotice(5),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-3", "msg-seq-5"]);
  });

  it("shows both when an entry that draws something sits between them", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      systemEntry(4, "model-fallback", { fromModel: "a", toModel: "b" }),
      restartNotice(5),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual([
      "msg-seq-3",
      "msg-seq-4",
      "msg-seq-5",
    ]);
  });

  it("counts the badge a restart leaves as one of them, whichever comes last", () => {
    const badgeLast = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      abortNotice(4, "gateway_restart"),
    ]);
    const badgeFirst = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      abortNotice(3, "gateway_restart"),
      restartNotice(4),
    ]);

    expect(noticesIn(badgeLast).map((notice) => notice.id)).toEqual(["msg-seq-4"]);
    expect(noticesIn(badgeFirst).map((notice) => notice.id)).toEqual(["msg-seq-4"]);
    expect(noticesIn(badgeLast)[0]?.custom?.system?.data?.reason).toBe("gateway_restart");
  });

  it.each([
    ["the operator's own stop", "user_stop"],
    ["a timeout", "request_timeout"],
    ["a closer with no reason", undefined],
  ])("leaves a badge for %s as it is", (_name, reason) => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      abortNotice(4, reason),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-3", "msg-seq-4"]);
  });

  // The operator never sees these, so they do not stand between two notices.
  // The entries stay in the transcript, and so in the thread's timeline.
  it.each([
    [
      "the surface presence notice",
      "system-notice",
      { source: "surface", surface: "site-assist", event: "attached", instanceId: "p1" },
    ],
    [
      "the voice interruption duplicate",
      "system-notice",
      { source: "voice", event: "interrupted" },
    ],
    ["the share wake", "share-wake", {}],
  ])("is not parted by %s", (_name, type, data) => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      systemEntry(4, type, data),
      restartNotice(5),
    ]);

    // The stop notice (3) is gone; the hidden entry (4) stays in the timeline
    // and draws nothing; the restart notice (5) is the one the operator sees.
    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-4", "msg-seq-5"]);
  });

  // Chat 0a0b705d on mai (2026-11-12): a Sidekick reconnecting during the
  // restart wrote this entry between the drain's note and the boot's entry. It
  // has no card, so the operator saw two notices with nothing between them.
  it("is not parted by the Sidekick line a reconnect writes", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      systemEntry(4, "sidekick-mode-changed", { nodeId: "node-1", mode: "observe" }),
      restartNotice(5),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-4", "msg-seq-5"]);
  });

  // The entries the converter drops before the fold, as for the model alone (MODEL_ONLY_SYSTEM_ENTRY_TYPES): they are
  // no row at all, so they stand between nothing, rather than a row that draws nothing.
  const DROPPED_AS_MODEL_ONLY = new Set<string>(["compaction-warning"]);

  it.each([...ENTRY_TYPES_WITH_NO_CARD].filter((type) => !DROPPED_AS_MODEL_ONLY.has(type)))(
    "is not parted by an entry of type %s, which has no card",
    (type) => {
      const thread = convert([
        user(1, "list the files"),
        reply(2, "Looking."),
        stopNotice(3),
        systemEntry(4, type),
        restartNotice(5),
      ]);

      expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-4", "msg-seq-5"]);
    },
  );

  it.each([...DROPPED_AS_MODEL_ONLY])("is not parted by an entry of type %s, which is no row at all", (type) => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      systemEntry(4, type),
      restartNotice(5),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-5"]);
  });

  it("is not parted by a row that draws nothing", () => {
    const thread = convert([
      user(1, "list the files"),
      reply(2, "Looking."),
      stopNotice(3),
      wire(4, { role: "assistant", content: [], stopReason: "error" }),
      restartNotice(5),
    ]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-5"]);
  });

  it("collapses notices that have no row to follow", () => {
    const thread = convert([stopNotice(1), restartNotice(2)]);

    expect(thread.map((message) => message.id)).toEqual(["msg-seq-2"]);
  });

  it("leaves a single notice alone", () => {
    const thread = convert([user(1, "list the files"), reply(2, "Looking."), stopNotice(3)]);

    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-3"]);
  });

  it("hands the earlier notices' sequence numbers to the one kept", () => {
    const rows = mapRawChatMessages([stopNotice(3), restartNotice(4)]);
    const kept = collapseInterruptionNotices(rows, () => true);

    expect(kept).toHaveLength(1);
    expect(kept[0]?.transcriptSeqs).toEqual([4]);
    expect(kept[0]?.coveredSeqs).toEqual([3]);
  });
});

describe("a stopped attempt with nothing to read", () => {
  it("draws no card for thinking and a tool call the stop cut off", () => {
    const thread = convert([
      user(1, "list the files"),
      stopped(2, [thinking, cutOffCall], { input: 4600, output: 3 }),
      stopNotice(3),
      restartNotice(4),
      reply(5, "Here they are."),
    ]);

    expect(failedAttemptsIn(thread)).toEqual([]);
    // The user's message, then the answer after the notice. Nothing in between.
    expect(thread.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("draws no card for thinking alone", () => {
    const thread = convert([user(1, "hello"), stopped(2, [thinking]), reply(3, "Hello.")]);

    expect(failedAttemptsIn(thread)).toEqual([]);
    expect(thread.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("draws no card for text that is only whitespace", () => {
    const thread = convert([
      user(1, "hello"),
      stopped(2, [{ type: "text", text: "  \n " }, cutOffCall]),
      stopNotice(3),
    ]);

    expect(failedAttemptsIn(thread)).toEqual([]);
  });

  it("treats a failed attempt the same way", () => {
    const thread = convert([
      user(1, "hello"),
      wire(2, { role: "assistant", content: [thinking, cutOffCall], stopReason: "error" }),
      reply(3, "Hello."),
    ]);

    expect(failedAttemptsIn(thread)).toEqual([]);
  });

  it("folds into the answer that follows and keeps what it cost", () => {
    const thread = convert([
      user(1, "hello"),
      stopped(2, [thinking, cutOffCall], { input: 4600, output: 3 }),
      wire(3, {
        role: "assistant",
        content: [{ type: "text", text: "Hello." }],
        stopReason: "stop",
        usage: { input: 100, output: 20 },
      }),
    ]);

    expect(thread.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(failedAttemptsIn(thread)).toEqual([]);
    expect(thread[1]?.metadata?.custom?.usage).toMatchObject({ input: 4700, output: 23 });
  });

  it("keeps a stopped attempt that wrote something", () => {
    const thread = convert([
      user(1, "migrate it"),
      stopped(2, [{ type: "text", text: "Starting on the migration" }, cutOffCall]),
      stopNotice(3),
    ]);

    const [card] = failedAttemptsIn(thread);
    expect(card?.metadata?.custom?.failedAttempt).toEqual({ reason: "aborted" });
    expect(JSON.stringify(card?.content)).toContain("Starting on the migration");
  });

  it("keeps a stopped attempt whose tool call had finished", () => {
    const thread = convert([
      user(1, "list the files"),
      stopped(2, [cutOffCall]),
      wire(3, {
        role: "toolResult",
        toolCallId: "call-cut",
        toolName: "exec",
        content: [{ type: "text", text: "a.txt\nb.txt" }],
      }),
    ]);

    expect(failedAttemptsIn(thread)).toHaveLength(1);
  });

  it("reads a fragment stored as a plain string the same way", () => {
    const withWords = convert([
      user(1, "migrate it"),
      wire(2, { role: "assistant", content: "Starting on the migration", stopReason: "aborted" }),
    ]);
    const withoutWords = convert([
      user(1, "migrate it"),
      wire(2, { role: "assistant", content: "  \n ", stopReason: "aborted" }),
    ]);

    expect(failedAttemptsIn(withWords)).toHaveLength(1);
    expect(failedAttemptsIn(withoutWords)).toEqual([]);
  });

  it("keeps a stopped attempt that produced an image", () => {
    const thread = convert([
      user(1, "draw it"),
      stopped(2, [{ type: "image", data: "aGk=", mimeType: "image/png" }]),
    ]);

    expect(failedAttemptsIn(thread)).toHaveLength(1);
  });
});

describe("the operator's three in a row", () => {
  it("leaves the earlier steps, the one notice and the new reply", () => {
    const thread = convert([
      user(1, "list the files"),
      wire(2, { role: "assistant", content: [cutOffCall], stopReason: "toolUse" }),
      wire(3, {
        role: "toolResult",
        toolCallId: "call-cut",
        toolName: "exec",
        content: [{ type: "text", text: "a.txt" }],
      }),
      stopped(4, [thinking, { ...cutOffCall, id: "call-2" }], { input: 4600, output: 3 }),
      stopNotice(5),
      restartNotice(6),
      reply(7, "Here they are."),
    ]);

    expect(thread.map((message) => message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(failedAttemptsIn(thread)).toEqual([]);
    expect(noticesIn(thread).map((notice) => notice.id)).toEqual(["msg-seq-6"]);
  });
});
