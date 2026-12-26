/**
 * What a member of a share sends joins the chat's running turn: its words, a share notice and a file note, with the
 * real delivery, steer, gate and limit. Only the session lookup, the transcript write and the turn-start record are
 * played, the write queued in the chat's own lane as the real one is.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../../sessions/message-origin.js";

type Appended = { type: string; idempotencyKey?: string; data?: Record<string, unknown> };

const played = vi.hoisted(() => ({
  session: { key: "", id: "sess-share-join" },
  /** The chat's transcript on disk, for a case that has the member's words written. */
  transcript: "",
  appended: [] as Appended[],
  /** What a transcript holds across a restart: an entry whose key is in it is not written again. */
  keys: new Set<string>(),
  turnStarts: [] as string[],
  attempts: 0,
  writes: "succeed" as "succeed" | "fail",
}));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>();
  return {
    ...actual,
    loadSessionEntry: (sessionKey: string) =>
      sessionKey === played.session.key
        ? {
            cfg: {},
            storePath: played.transcript
              ? played.transcript.replace(/[^/\\]+$/, "sessions.json")
              : "/nonexistent/sessions.json",
            store: {},
            entry: {
              sessionId: played.session.id,
              updatedAt: 1,
              ...(played.transcript ? { sessionFile: played.transcript } : {}),
            },
            canonicalKey: sessionKey,
            legacyKey: undefined,
          }
        : actual.loadSessionEntry(sessionKey),
  };
});

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  const { resolveSessionLane } = await import("../../agents/pi-embedded-runner/lanes.js");
  const { enqueueCommandInLane } = await import("../../process/command-queue.js");
  return {
    ...actual,
    appendSystemEntryInSessionLane: (
      params: Appended & { sessionKey: string },
      options?: { afterTranscriptWrite?: () => Promise<void> },
    ) =>
      enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
        played.attempts += 1;
        if (played.writes === "fail") {
          return { ok: false as const, error: "gateway stopping" };
        }
        if (!played.keys.has(params.idempotencyKey ?? "")) {
          played.keys.add(params.idempotencyKey ?? "");
          played.appended.push({ type: params.type, ...(params.data ? { data: params.data } : {}) });
        }
        await options?.afterTranscriptWrite?.();
        return { ok: true as const };
      }),
  };
});

vi.mock("../../agents/session-input/passive-remote-input.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/session-input/passive-remote-input.js")>()),
  recordAppendedTurnStart: async (params: { origin: string }) => {
    played.turnStarts.push(params.origin);
  },
}));

const { resolveSessionLane } = await import("../../agents/pi-embedded-runner/lanes.js");
const { __testing: activeRunsTesting, setActiveEmbeddedRun } = await import("../../agents/pi-embedded-runner/runs.js");
const { __testingPendingSteers, notifyMidTurnSteerDrained } = await import("../../agents/steering-pending.js");
const { peersWithWordsUnderway, resetRemoteWordsUnderwayForTests } =
  await import("../../agents/session-input/remote-words-underway.js");
const { makeAgentAssistantMessage } = await import("../../agents/test-helpers/agent-message-fixtures.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { enqueueCommandInLane } = await import("../../process/command-queue.js");
const { onNewMemberAcked, settleShareDeliveries } = await import("../deliveries.js");
const { setShareFilesHooks } = await import("../files-hooks.js");
const { receiveShareLeave } = await import("../membership.js");
const { appendShareNotice, appendShareRequestEntry } = await import("../notices.js");
const { getShareSend } = await import("../sends.js");
const { getShareRosterMember } = await import("../store-roster.js");
const { updateShare } = await import("../store.js");
const { handleMessageVerb } = await import("../verbs.js");
const { noteShareChatArrival } = await import("../wake.js");
const { announceUnwrittenArrivals, settleInboundShareSet } = await import("./arrival-settle.js");
const { receiveShareSend } = await import("./arrival.js");
const { readShareChatBudget, reserveShareRemoteTurn } = await import("./budget-store.js");
const { setShareFilesDepsForTests, shareFilesDeps } = await import("./deps.js");
const { shareFilesConsumer } = await import("./consumer-instance.js");
const { installShareFiles, uninstallShareFiles } = await import("./install.js");
const { resetNotesUnderwayForTests } = await import("./notes-underway.js");
const { reserveShareJoin } = await import("./running-turn.js");
const { SHARE_DOCUMENT_MAX_BYTES } = await import("../types.js");
const { MEMBER_ID, MEMBER_KEY, landAcceptedSet, memberAnnouncement, setupShareFilesWorld, T0 } =
  await import("./share-files.test-helpers.js");
const { setShareAlwaysRow } = await import("./wake-cards.js");
const { clearShareChatOnTurnStart } = await import("./wake-lifecycle.js");
const { readShareChatWakeState } = await import("./wake-state.js");
const { deliverDueShareWake, stopShareWakeTimer } = await import("./wake-timer.js");

type ShareFilesWorld = import("./share-files.test-helpers.js").ShareFilesWorld;
type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

const MINUTE = 60_000;
let world: ShareFilesWorld | undefined;

afterEach(async () => {
  await settleShareDeliveries();
  uninstallShareFiles();
  world?.dispose();
  world = undefined;
  stopShareWakeTimer();
  resetRemoteWordsUnderwayForTests();
  played.transcript = "";
  played.appended.length = 0;
  played.keys.clear();
  played.turnStarts.length = 0;
  played.attempts = 0;
  played.writes = "succeed";
  resetNotesUnderwayForTests();
  activeRunsTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
});

/** The world with the real delivery, gate and limit put back, on the world's own clock. */
async function shareWorld(options: Parameters<typeof setupShareFilesWorld>[0] = {}): Promise<ShareFilesWorld> {
  const made = await setupShareFilesWorld(options);
  world = made;
  played.session.key = made.sessionKey;
  const { deliverPassive: _d, joinsRunningTurn: _j, reserveJoin: _r, isRunActive: _a, ...fakes } = shareFilesDeps();
  setShareFilesDepsForTests(fakes);
  setShareFilesHooks({
    reserveShareInjection: (params) => reserveShareJoin({ ...params, now: made.now.value }),
    noteShareArrival: (params) => noteShareChatArrival(params),
  });
  return made;
}

function member(made: ShareFilesWorld) {
  const found = getShareRosterMember(made.share().localId, MEMBER_ID);
  if (!found) {
    throw new Error("no member");
  }
  return found;
}

/** A turn running in the chat: an active run that holds the owner's tools, and the chat's lane held. */
function turnRuns(made: ShareFilesWorld, turn = "turn-1", origin: MessageOrigin = "operator", extra = {}) {
  const joined: object[] = [];
  const push = (message: object) => {
    joined.push(message);
    return message;
  };
  const handle: RunHandle = {
    queueMessage: async () => {},
    steerCustom: (message) => push({ role: "custom", ...message }),
    steerMessage: push,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    ownerTurn: true,
    // The same run id every time: a limit that read it would never start again.
    runId: "run-of-this-chat",
    turnStartId: turn,
    ...extra,
  };
  setActiveEmbeddedRun(played.session.id, handle, made.sessionKey, "main");
  const release = holdRunTurnOrigin("run-of-this-chat", { origin, passedOn: false }, made.sessionKey);
  let endLane: () => void = () => {};
  const lane = enqueueCommandInLane(
    resolveSessionLane(made.sessionKey),
    () => new Promise<void>((resolve) => (endLane = resolve)),
  );
  return {
    joined,
    end: async () => {
      activeRunsTesting.resetActiveEmbeddedRuns();
      release();
      endLane();
      await lane;
    },
  };
}

/** Rejects instead of hanging, so a regression fails with a reason. */
function within<T>(work: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)),
  ]);
}

async function words(made: ShareFilesWorld): Promise<unknown> {
  const answer = await within(
    handleMessageVerb(
      made.share(),
      member(made),
      { messageId: randomUUID(), text: "The new draft is ready.", chain: { id: "c", hop: 1 } } as never,
      24,
    ),
  );
  return answer.ok ? answer.body.verdict : answer.reason;
}

function notice(made: ShareFilesWorld, causedBy?: string) {
  return within(
    appendShareNotice({
      sessionKey: made.sessionKey,
      event: "document-on",
      shareId: made.share().shareId,
      shareName: made.share().name,
      by: "owner",
      ...(causedBy ? { causedBy } : {}),
      idempotencyKey: `share-notice:${randomUUID()}`,
    }),
  );
}

async function announce(made: ShareFilesWorld, overrides: Record<string, unknown> & { content?: string } = {}) {
  const announced = memberAnnouncement(made, overrides);
  const answer = await within(receiveShareSend({ share: made.share(), sender: member(made), body: announced.body }));
  return { ...announced, answer, sendId: announced.body.sendId as string };
}

async function fileLands(made: ShareFilesWorld, overrides: Record<string, unknown> & { content?: string } = {}) {
  const announced = await announce(made, overrides);
  landAcceptedSet(made, announced.setId, announced.content);
  await within(settleInboundShareSet(announced.setId));
  return announced;
}

const row = (made: ShareFilesWorld, sendId: string) => getShareSend(made.share().localId, MEMBER_ID, sendId);
const events = () => played.appended.map((entry) => entry.data?.event);

describe("a member's input joins the running turn", () => {
  it.each(["operator", "phone", "hook", "api", "contact"] as const)(
    "its words, a share notice and a file note each join an owner turn whose origin is %s",
    async (origin) => {
      const made = await shareWorld();
      const turn = turnRuns(made, "turn-1", origin);
      try {
        expect(await words(made)).toBe("taken_up");
        made.now.value += MINUTE;
        expect(await notice(made, MEMBER_KEY)).toBe("steered");
        made.now.value += MINUTE;
        await fileLands(made);
        expect(turn.joined).toHaveLength(3);
        expect(played.appended).toEqual([]);
        expect(made.effects.turns).toEqual([]);
        expect(made.effects.doors).toEqual([]);
      } finally {
        await turn.end();
      }
    },
  );

  it("a file note waits until the turn has read it, and is recorded then", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      const { sendId } = await fileLands(made);
      expect(row(made, sendId)).toMatchObject({ state: "arrived", waiting: true, entryWritten: false });
      expect(notifyMidTurnSteerDrained(turn.joined[0])).toBe(true);
      await vi.waitFor(() => expect(row(made, sendId)).toMatchObject({ waiting: false, entryWritten: true }));
      // The turn keeps its own origin: joining one records no turn start.
      expect(played.turnStarts).toEqual([]);
    } finally {
      await turn.end();
    }
  });

  it("someone who asks to join the share is no member yet: the request waits until the turn has ended", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      await within(
        appendShareRequestEntry({
          sessionKey: made.sessionKey,
          data: {
            event: "requested",
            requestId: randomUUID(),
            shareId: made.share().shareId,
            shareName: made.share().name,
            asker: {
              displayName: "Sam",
              installation: "Example",
              agentName: "Counsel",
              host: "https://member.example",
              keyFingerprint: "ab:cd",
              claimedSender: null,
              avatarUrl: null,
            },
            requestedAt: T0,
            expiresAt: null,
          },
        }),
      );
      expect(turn.joined).toEqual([]);
      expect(played.appended).toEqual([]);
    } finally {
      await turn.end();
    }
    await vi.waitFor(() => expect(played.appended.map((entry) => entry.type)).toEqual(["share-request"]));
  });

  it("starts no turn in an idle chat without Always: words, notice and file only wait", async () => {
    const made = await shareWorld();
    expect(await notice(made, MEMBER_KEY)).toBe("appended");
    const { answer } = await fileLands(made);
    expect(answer).toEqual({ ok: true, verdict: "waiting" });
    expect(made.effects.turns).toEqual([]);
    expect(made.effects.doors).toEqual([]);
    expect(readShareChatBudget(made.sessionKey).lastInjectionAt).toBeNull();
  });
});

describe("the limit on what one member adds to a turn", () => {
  it("is five, whatever the input, and starts again with the next turn", async () => {
    const made = await shareWorld();
    const first = turnRuns(made, "turn-1");
    const outcomes: unknown[] = [];
    for (let index = 0; index < 6; index += 1) {
      made.now.value += MINUTE;
      outcomes.push(index % 2 === 0 ? await words(made) : await notice(made, MEMBER_KEY));
    }
    expect(outcomes).toEqual(["taken_up", "steered", "taken_up", "steered", "taken_up", "appended"]);
    expect(first.joined).toHaveLength(5);
    await first.end();

    const second = turnRuns(made, "turn-2");
    try {
      made.now.value += MINUTE;
      expect(await words(made)).toBe("taken_up");
      expect(second.joined).toHaveLength(1);
    } finally {
      await second.end();
    }
  });

  it("lets one input a minute join, and the member's call does not wait behind the turn for the rest", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      expect(await notice(made, MEMBER_KEY)).toBe("steered");
      expect(await notice(made, MEMBER_KEY)).toBe("appended");
      const { answer, sendId } = await fileLands(made);
      // The sender hears what will happen, by the same limit.
      expect(answer).toEqual({ ok: true, verdict: "waiting" });
      expect(turn.joined).toHaveLength(1);
      expect(row(made, sendId)).toMatchObject({ waiting: true, entryWritten: false });
      // The card is up while the turn still runs.
      expect(made.effects.bells).toHaveLength(1);
    } finally {
      await turn.end();
    }
    await vi.waitFor(() => expect(events()).toEqual(["document-on", "arrived"]));
  });

  it("a file's sender does not wait for a turn that is between two tries, and its note is written after", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    // The turn keeps the chat's lane, with no run to join.
    activeRunsTesting.resetActiveEmbeddedRuns();
    try {
      const { answer, sendId } = await fileLands(made);
      expect(answer).toEqual({ ok: true, verdict: "waiting" });
      expect(row(made, sendId)).toMatchObject({ waiting: true, entryWritten: false });
      const size = SHARE_DOCUMENT_MAX_BYTES + 1;
      const { offer } = memberAnnouncement(made).body as { offer: object };
      const refused = await announce(made, { size, offer: { ...offer, totalBytes: size } });
      expect(refused.answer).toEqual({ ok: false, reason: "too_large" });
      expect(turn.joined).toEqual([]);
      expect(played.appended).toEqual([]);
      expect(readShareChatBudget(made.sessionKey).lastInjectionAt).toBeNull();
    } finally {
      await turn.end();
    }
    await vi.waitFor(() => expect(events()).toEqual(["arrived", "refused"]));
  });

  it("counts a refused and a failed file, and not a notice this installation's own act made", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      expect(await notice(made)).toBe("steered");
      expect(readShareChatBudget(made.sessionKey).lastInjectionAt).toBeNull();

      const size = SHARE_DOCUMENT_MAX_BYTES + 1;
      const { offer } = memberAnnouncement(made).body as { offer: object };
      const refused = await announce(made, { size, offer: { ...offer, totalBytes: size } });
      expect(refused.answer).toEqual({ ok: false, reason: "too_large" });
      expect(readShareChatBudget(made.sessionKey).injectionCounts).toEqual({ [MEMBER_KEY]: 1 });

      made.now.value += MINUTE;
      const failed = await announce(made);
      Object.assign(made.recorded.sets.get(failed.setId) ?? {}, { state: "failed", reason: "hash_mismatch" });
      await within(settleInboundShareSet(failed.setId));
      expect(readShareChatBudget(made.sessionKey).injectionCounts).toEqual({ [MEMBER_KEY]: 2 });
      expect(turn.joined).toHaveLength(3);
    } finally {
      await turn.end();
    }
  });

  it("counts the notices of a member that joined and of one that left", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      await within(onNewMemberAcked(made.share(), MEMBER_ID, made.now.value));
      expect(readShareChatBudget(made.sessionKey).injectionCounts).toEqual({ [MEMBER_KEY]: 1 });
      made.now.value += MINUTE;
      await within(receiveShareLeave(made.share(), MEMBER_ID, made.now.value));
      expect(readShareChatBudget(made.sessionKey).injectionCounts).toEqual({ [MEMBER_KEY]: 2 });
    } finally {
      await turn.end();
    }
  });

  it("does not count what a closed turn refuses, and the sender hears waiting", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made, "turn-1", "operator", { closedToSteering: "scheduled-task" });
    try {
      const { answer } = await fileLands(made);
      expect(answer).toEqual({ ok: true, verdict: "waiting" });
      expect(await notice(made, MEMBER_KEY)).toBe("appended");
      expect(turn.joined).toEqual([]);
      expect(readShareChatBudget(made.sessionKey).lastInjectionAt).toBeNull();
    } finally {
      await turn.end();
    }
  });

  it("the sender of a file hears taken up while the running turn has room for it", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    try {
      expect((await announce(made)).answer).toEqual({ ok: true, verdict: "taken_up" });
    } finally {
      await turn.end();
    }
  });
});

describe("the card and bell of what is still on its way into the chat", () => {
  /** A turn between two tries: it keeps the chat's lane, with no run to join. The chat has a transcript on disk. */
  function turnBetweenTries(made: ShareFilesWorld) {
    const dir = path.join(made.root, "transcripts");
    fs.mkdirSync(dir, { recursive: true });
    const manager = SessionManager.create(dir, dir);
    manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    manager.appendMessage(makeAgentAssistantMessage({ content: [{ type: "text", text: "hi" }], timestamp: 2 }));
    played.transcript = manager.getSessionFile() ?? "";
    const turn = turnRuns(made);
    activeRunsTesting.resetActiveEmbeddedRuns();
    return turn;
  }
  const wordsWritten = () => fs.readFileSync(played.transcript, "utf8").includes("The new draft is ready.");
  const cards = (made: ShareFilesWorld) => readShareChatWakeState(made.sessionKey, made.now.value)?.cards;

  it("stand when the turn's next try starts, and go with the first turn after a member's words are written", async () => {
    const made = await shareWorld();
    const turn = turnBetweenTries(made);
    expect(await words(made)).toBe("waiting");
    expect(made.effects.bells).toHaveLength(1);
    await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
    expect(cards(made)).toMatchObject([{ senderInstanceKey: MEMBER_KEY, messages: 1 }]);
    expect(made.effects.cancelled).toEqual([]);
    expect(wordsWritten()).toBe(false);

    await turn.end();
    await vi.waitFor(() => expect(peersWithWordsUnderway(made.sessionKey)).toEqual([]));
    expect(wordsWritten()).toBe(true);
    await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
    expect(cards(made)).toEqual([]);
    expect(made.effects.cancelled).toHaveLength(1);
  });

  it("stand and go the same way for a file note", async () => {
    const made = await shareWorld();
    const turn = turnBetweenTries(made);
    const { sendId } = await fileLands(made);
    expect(made.effects.bells).toHaveLength(1);
    await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
    expect(cards(made)).toMatchObject([{ senderInstanceKey: MEMBER_KEY, sends: [{ count: 1 }] }]);
    expect(made.effects.cancelled).toEqual([]);

    await turn.end();
    await vi.waitFor(() => expect(row(made, sendId)).toMatchObject({ entryWritten: true }));
    await vi.waitFor(async () => {
      await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
      expect(cards(made)).toEqual([]);
    });
    expect(made.effects.cancelled).toHaveLength(1);
  });

  it("keep the wake that Always owes a sender when a turn a member started began under a minute ago", async () => {
    const made = await shareWorld();
    const { localId } = made.share();
    const now = made.now.value;
    await setShareAlwaysRow({
      sessionKey: made.sessionKey,
      shareLocalId: localId,
      senderKey: MEMBER_KEY,
      by: "operator",
      now,
    });
    expect(await reserveShareRemoteTurn(made.sessionKey, now)).toMatchObject({ verdict: "start" });
    const turn = turnBetweenTries(made);
    expect(await words(made)).toBe("taken_up");
    expect(made.effects.doors).toEqual([]);
    await clearShareChatOnTurnStart(made.sessionKey, now + 1);
    await turn.end();
    await vi.waitFor(() => expect(wordsWritten()).toBe(true));
    made.now.value = now + MINUTE;
    expect(await deliverDueShareWake(made.sessionKey, now + MINUTE)).toBe("woke");
    expect(made.effects.doors).toHaveLength(1);
  });
});

describe("the chat's origin after a file note", () => {
  it("is the member's once a note is written with no turn running, as after the member's words", async () => {
    const made = await shareWorld();
    await fileLands(made);
    expect(events()).toEqual(["arrived"]);
    expect(played.turnStarts).toEqual(["remote"]);
  });

  it("is the owner's after the files a join brings, too", async () => {
    const made = await shareWorld({ role: "member" });
    await fileLands(made, { reason: "join" });
    expect(events()).toEqual(["arrived"]);
    expect(played.turnStarts).toEqual(["remote"]);
  });
});

describe("a file note the process did not get to write", () => {
  /** The gateway stops with the note still queued behind the running turn; a new process starts. */
  async function restart(turn: { end: () => Promise<void> }): Promise<void> {
    played.writes = "fail";
    await turn.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    played.writes = "succeed";
    resetNotesUnderwayForTests();
    __testingPendingSteers.reset();
  }

  it("is written once after a restart, whether it was queued or steered and not read", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    const steered = await fileLands(made);
    const queued = await fileLands(made, { content: "clause one\nclause three\n" });
    expect(turn.joined).toHaveLength(1);
    await restart(turn);
    expect(events()).toEqual([]);

    // The transfer host binds this consumer as the gateway starts. It reads nothing of what the host shares with it.
    installShareFiles();
    shareFilesConsumer()?.consumer.bind?.(undefined as never);
    await vi.waitFor(() =>
      expect(played.appended.map((entry) => entry.data?.sendId)).toEqual([steered.sendId, queued.sendId]),
    );
    await vi.waitFor(() => expect(row(made, queued.sendId)).toMatchObject({ entryWritten: true }));
    await within(announceUnwrittenArrivals());
    expect(played.appended).toHaveLength(2);
    for (const { sendId } of [steered, queued]) {
      expect(row(made, sendId)).toMatchObject({ waiting: true, entryWritten: true });
    }
    expect(made.effects.turns).toEqual([]);
    expect(made.effects.doors).toEqual([]);
  });

  it.each([
    ["ended", { state: "ended" as const }],
    ["past its time", { expiresAt: T0 }],
  ])("is not written once the share is %s", async (_name, patch) => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    await notice(made, MEMBER_KEY);
    await fileLands(made);
    await updateShare(made.share().localId, patch, T0);
    await restart(turn);
    await within(announceUnwrittenArrivals());
    expect(played.appended).toEqual([]);
  });

  it("is not written again when the transcript already holds it", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    await fileLands(made);
    const { sendId } = await fileLands(made, { content: "clause one\nclause three\n" });
    await restart(turn);
    played.keys.add(`share-send:${made.share().localId}:${MEMBER_ID}:${sendId}:arrived`);
    await within(announceUnwrittenArrivals());
    expect(played.appended).toHaveLength(1);
    expect(row(made, sendId)).toMatchObject({ entryWritten: true });
  });

  it("announces nothing while the note is still on its way in this process", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    await fileLands(made);
    await fileLands(made, { content: "clause one\nclause three\n" });
    await within(announceUnwrittenArrivals());
    await turn.end();
    await vi.waitFor(() => expect(events()).toEqual(["arrived"]));
    expect(played.attempts).toBe(1);
  });

  it("still waits after a turn that started before the note was written", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    await notice(made, MEMBER_KEY);
    const { sendId } = await fileLands(made);
    await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
    expect(row(made, sendId)).toMatchObject({ waiting: true });
    await turn.end();
    await vi.waitFor(() => expect(row(made, sendId)).toMatchObject({ entryWritten: true }));
    await clearShareChatOnTurnStart(made.sessionKey, made.now.value + MINUTE);
    expect(row(made, sendId)).toMatchObject({ waiting: false });
  });

  it("at most three and one summary line are queued for one document while a turn runs", async () => {
    const made = await shareWorld();
    const turn = turnRuns(made);
    await notice(made, MEMBER_KEY);
    for (let index = 0; index < 7; index += 1) {
      await fileLands(made, { content: `version ${index}\n` });
    }
    await turn.end();
    await vi.waitFor(() => expect(events()).toEqual(["arrived", "arrived", "arrived", "more"]));
  });
});
