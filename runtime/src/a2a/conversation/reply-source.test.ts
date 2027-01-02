import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the agent in a conversation said, read out of a REAL transcript file.
 *
 * THE MODULE THIS COVERS HAD NO TEST, AND THAT IS WHY IT SHIPPED BROKEN.
 * `reply-source.ts` decides what a peer hears, and the only coverage near it
 * drove `reply-stream.ts` with a scripted watcher -- so the one thing never
 * exercised was this module reading a transcript the runtime actually wrote.
 * On two real instances the hosting agent answered three times out of three,
 * the peer received nothing, and the task still settled `completed`: settling
 * is decided by runtime state, not by whether anything was sent, so every
 * observable said the exchange had finished normally.
 *
 * The cause was a shape. `readTranscriptTailBranch` hands back the raw parsed
 * LINE -- an envelope, `{ id, parentId, type, message }` -- and the projection's
 * assistant arm reads `role` off whatever it is handed. Given the envelope it
 * answered undefined every time.
 *
 * So the fixture writes the transcript through the REAL appender rather than
 * hand-rolling rows: a hand-rolled row records what I believed the shape was,
 * which is the belief that was wrong. One double, at the edge, for the reason
 * the sibling suites double it -- a unit test has no session store on disk.
 */

const doubles = vi.hoisted(() => ({ loadSessionEntry: vi.fn(), jailed: false }));

// The one fact that picks the source, doubled at its owner so a case can ask
// for a jailed agent's chat without standing up a sandbox registration.
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => doubles.jailed,
}));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));

import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createSessionTranscriptHeader } from "../../config/sessions.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
} from "../../gateway/server-methods/chat-transcript-append.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { buildTeamChatTranscriptMessage } from "../../sessions/team-chat.js";
import { appendTranscriptMessage, type TranscriptAppendableMessage } from "../../sessions/transcript-append.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { markA2aContextDeleted, openA2aContext, readA2aContextCarriedMark } from "../store/contexts.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import { a2aHostedSessionKey } from "./hosted-session-key.js";
import { buildA2aPeerSendRecord } from "./peer-send.js";
import {
  A2A_FINISHED_TASK_READ,
  A2A_REPLY_WATCH_DEADLINE_MS,
  a2aReplyWatchDeadlineMs,
  markA2aConversationLeaf,
  readA2aConversationReplies,
  watchA2aConversationReplies,
  type A2aConversationOutput,
} from "./reply-source.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

const CONTEXT_KEY = "grant-1:ctx-1";
const SESSION_KEY = a2aHostedSessionKey({ localAgentId: "general", contextKey: CONTEXT_KEY });
const SESSION_ID = "session-reply-source-1";
const HOSTED = { contextKey: CONTEXT_KEY, localSessionKey: SESSION_KEY, localAgentId: "general" };

let home: string;
let transcriptPath: string;
/**
 * A real 1p.db, for the conversation's carried mark. Every watch that names
 * its conversation reads and moves it, so without this a case would reach the
 * developer's own state directory.
 */
let env: A2aTestEnvironment;

function appendAssistant(message: string): void {
  const written = appendAssistantTranscriptMessage({
    message,
    sessionId: SESSION_ID,
    storePath: path.join(home, "sessions.json"),
    sessionFile: transcriptPath,
    agentId: "general",
  });
  expect(written.ok, JSON.stringify(written)).toBe(true);
}

/**
 * What the `teammate` arm records for a send to the other side, written as the
 * transcript guard writes it: the record's own builder, the team-chat row's own
 * builder, the runtime's own appender.
 */
function appendSend(
  message: string,
  to: { contextKey: string; localSessionKey: string; localAgentId: string } = HOSTED,
  origin?: MessageOrigin,
  scheduledJobs?: string[],
): void {
  appendTranscriptMessage(
    transcriptPath,
    buildTeamChatTranscriptMessage({
      message,
      teamChat: buildA2aPeerSendRecord({ conversation: to, replyId: `reply-${message}` }),
      provenance: {
        kind: "inter_session",
        sourceSessionKey: to.localSessionKey,
        sourceTool: "teammate",
        ...(origin ? { origin } : {}),
        ...(scheduledJobs ? { scheduledJobs } : {}),
      },
    }) as TranscriptAppendableMessage,
  );
}

function appendUser(message: string): void {
  const written = appendUserTranscriptMessage({
    message,
    savedImages: [],
    sessionKey: SESSION_KEY,
    sessionId: SESSION_ID,
    storePath: path.join(home, "sessions.json"),
    sessionFile: transcriptPath,
    agentId: "general",
    idempotencyKey: `user-${message}`,
    timestamp: Date.now(),
  });
  expect(written.ok, JSON.stringify(written)).toBe(true);
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-reply-source-db-");
  home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-reply-source-"));
  transcriptPath = path.join(home, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify(createSessionTranscriptHeader({ sessionId: SESSION_ID }))}\n`,
    "utf8",
  );
  doubles.loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: path.join(home, "sessions.json"),
    entry: { sessionId: SESSION_ID, sessionFile: transcriptPath },
    canonicalKey: SESSION_KEY,
  });
});

afterEach(() => {
  doubles.jailed = false;
  vi.clearAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
  env.dispose();
});

describe("what the conversation's agent has sent the other side", () => {
  // THE ONE THAT BITES: a shared chat is a team chat. The agent's prose stays
  // with its operator, and only what it SENT reaches the other side.
  it("sends the agent's explicit send, and none of its prose", () => {
    appendUser("please repeat exactly: swordfish");
    appendAssistant("Memory saved. The tool failed twice before it worked.");
    appendSend("swordfish");
    appendAssistant("I have told them.");

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.replies).toHaveLength(1);
    expect(read.replies[0]?.parts).toEqual([{ kind: "text", text: "swordfish" }]);
    // The id is the ENTRY's, not the inner message's: the peer deduplicates on
    // it and the entry is what has one id for the life of the row.
    expect(read.replies[0]?.entryId).toBeTruthy();
  });

  it("skips a row that was only progress notes, sends the next one without them, and leaves the transcript alone", () => {
    appendUser("when am I free?");
    // A model narrating before a tool call writes a row like this one, and
    // then the answer. Here both are drawn properly; over there the first
    // would be a message saying "Checking the calendar" and nothing else.
    appendSend("[*] Checking the calendar");
    appendSend("[*] Reading Tuesday\nYou are free on Tuesday.");

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    if (!read.ok) {
      return;
    }
    // ONE reply, not two with the first empty: nothing crosses for the row of
    // notes, not an empty message.
    expect(read.replies.map((reply) => reply.parts)).toEqual([[{ kind: "text", text: "You are free on Tuesday." }]]);
    // The local transcript still holds every note, for the local progress line.
    const onDisk = fs.readFileSync(transcriptPath, "utf8");
    expect(onDisk).toContain("[*] Checking the calendar");
    expect(onDisk).toContain("[*] Reading Tuesday");
  });

  it("sends nothing that was sent to anybody else: a local helper, or another conversation", () => {
    appendUser("please look into it");
    // From inside the same hosted chat, to a local helper.
    appendTranscriptMessage(
      transcriptPath,
      buildTeamChatTranscriptMessage({
        message: "helper, check the ledger",
        teamChat: {
          ...buildA2aPeerSendRecord({ conversation: HOSTED, replyId: "reply-helper" }),
          toAgentId: "helper",
          toSessionKey: "agent:helper:subagent:1",
        },
      }) as TranscriptAppendableMessage,
    );
    // A send recorded for a different hosted conversation.
    appendSend("for somebody else", {
      contextKey: "grant-1:ctx-other",
      localSessionKey: "agent:general:a2a:0000000000000000",
      localAgentId: "general",
    });
    // THE POSITIVE CONTROL, in the same transcript.
    appendSend("the ledger balances");

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    expect(read.ok ? read.replies.map((reply) => reply.parts) : null).toEqual([
      [{ kind: "text", text: "the ledger balances" }],
    ]);
  });

  /**
   * A TEAM ROOM: a second party's conversation in the same chat. Each party's
   * reply is read for its OWN conversation, so a send to one never rides the
   * other's task or the other's late pull.
   */
  it("in a chat with several conversations, reads each party only what was sent to them", () => {
    const joined = { contextKey: "grant-2:ctx-joined", localSessionKey: SESSION_KEY, localAgentId: "general" };
    appendUser("both of you, hello");
    appendSend("for the opener", HOSTED);
    appendSend("for the one who joined", joined);

    const texts = (contextKey?: string) => {
      const read = readA2aConversationReplies({
        localSessionKey: SESSION_KEY,
        ...(contextKey === undefined ? {} : { contextKey }),
      });
      return read.ok
        ? read.replies.flatMap((reply) => reply.parts.map((part) => (part as { text?: string }).text))
        : null;
    };
    expect(texts(HOSTED.contextKey)).toEqual(["for the opener"]);
    expect(texts(joined.contextKey)).toEqual(["for the one who joined"]);
    // Asked for nobody in particular, every send of the chat.
    expect(texts()).toEqual(["for the opener", "for the one who joined"]);
  });

  it("reads a send written before rows named their conversation to the chat's opener, and to nobody who joined", () => {
    appendUser("hello");
    // As the arm wrote it before a chat could hold two conversations.
    const legacy = buildA2aPeerSendRecord({ conversation: HOSTED, replyId: "reply-legacy" });
    delete legacy.toConversation;
    appendTranscriptMessage(
      transcriptPath,
      buildTeamChatTranscriptMessage({ message: "from before", teamChat: legacy }) as TranscriptAppendableMessage,
    );

    const opener = readA2aConversationReplies({ localSessionKey: SESSION_KEY, contextKey: HOSTED.contextKey });
    const joined = readA2aConversationReplies({ localSessionKey: SESSION_KEY, contextKey: "grant-2:ctx-joined" });
    expect(opener.ok ? opener.replies.length : null).toBe(1);
    expect(joined.ok ? joined.replies.length : null).toBe(0);
  });

  it("carries the row's provenance origin onto each reply and omits it on unstamped or scheduled rows", () => {
    appendUser("hello");
    appendSend("from-owner", HOSTED, "operator");
    appendSend("from-peer", HOSTED, "remote");
    appendSend("from-legacy", HOSTED);
    appendSend("from-scheduled", HOSTED, "operator", ["job-1"]);

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY, contextKey: HOSTED.contextKey });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    expect(read.ok ? read.replies.map((reply) => reply.turnOrigin) : null).toEqual([
      "operator",
      "remote",
      undefined,
      undefined,
    ]);
  });

  it("watches for one conversation's sends only", async () => {
    appendUser("both of you, hello");
    appendSend("for the one who joined", {
      contextKey: "grant-2:ctx-joined",
      localSessionKey: SESSION_KEY,
      localAgentId: "general",
    });
    appendSend("for the opener");

    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      contextKey: HOSTED.contextKey,
      deps: A2A_FINISHED_TASK_READ,
    })) {
      outputs.push(output);
    }
    const replies = outputs.flatMap((output) => (output.kind === "reply" ? [output.reply.parts] : []));
    expect(replies).toEqual([[{ kind: "text", text: "for the opener" }]]);
  });

  it("still crosses by the agent's reply when the chat's agent is jailed, because it has no teammate tool to send with", () => {
    doubles.jailed = true;
    appendUser("what are your opening hours?");
    appendAssistant("[*] Looking it up\nNine to five.");

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    // The reply, with its progress note taken out block by block as before.
    expect(read.ok ? read.replies.map((reply) => reply.parts) : null).toEqual([
      [{ kind: "text", text: "Nine to five." }],
    ]);
  });

  it("sends nothing of the operator's own turn", () => {
    appendUser("please repeat exactly: swordfish");

    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok).toBe(true);
    expect(read.ok ? read.replies : null).toEqual([]);
  });

  it("answers only what came after the mark", () => {
    appendUser("first question");
    appendSend("first answer");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    expect(mark).toBeTruthy();
    appendUser("second question");
    appendSend("second answer");

    const read = readA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      ...(mark ? { sinceEntryId: mark } : {}),
    });
    expect(read.ok).toBe(true);
    const texts = read.ok
      ? read.replies.flatMap((reply) => reply.parts.map((part) => ("text" in part ? part.text : "")))
      : [];
    expect(texts).toEqual(["second answer"]);
  });

  /**
   * A MARK THAT HAS LEFT THE BRANCH IS A REFUSAL, NOT SIXTY ROWS.
   *
   * The walk stopped at the mark OR at the hop limit, and the two are
   * indistinguishable from inside: a mark no longer on the active branch --
   * after a compaction, a rewind or a branch switch -- silently became "the
   * newest sixty rows", every assistant row among them projected, including
   * rows from before the mark. What a peer is owed is what came after its
   * message, and if that cannot be answered the honest answer is that it
   * cannot.
   */
  it("refuses a mark that is not on the branch rather than walking back past it", () => {
    appendUser("first question");
    appendSend("first answer");

    const read = readA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      sinceEntryId: "an-entry-this-branch-never-had",
    });

    expect(read.ok).toBe(false);
    expect(read.ok ? null : read.reason).toBe("mark_not_on_branch");
  });

  /**
   * AND THE WATCH RESYNCHRONISES RATHER THAN SETTLING.
   *
   * The refusal above is right at the READ. Making it terminal in the WATCH
   * traded a possible duplicate for a certain lost answer: the peer was told
   * its task failed while the host's reply sat finished in the transcript, and
   * the log line called it `chat_deleted`, which it was not. The condition is
   * not only a compaction or a rewind either -- the read walks a bounded
   * number of entries, so a turn writing more rows than that between two polls
   * puts the mark out of reach with nothing wrong at all. The `sent` set
   * exists for exactly this, and its own comment says so.
   */
  it("resynchronises a mark that has left the branch rather than losing the answer", async () => {
    appendUser("first question");
    appendSend("first answer");
    appendUser("second question");
    appendSend("second answer");

    let polls = 0;
    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      sinceEntryId: "an-entry-this-branch-never-had",
      // In flight for the first poll, finished by the second: the ordinary
      // shape of a turn that has already written its answer.
      deps: { turnInFlight: () => (polls += 1) <= 1, sleep: async () => {} },
    })) {
      outputs.push(output);
    }

    const texts = outputs.flatMap((output) =>
      output.kind === "reply" ? output.reply.parts.map((part) => ("text" in part ? part.text : "")) : [],
    );
    // The answer crossed, and each row exactly once.
    expect(texts).toEqual(["first answer", "second answer"]);
    const settled = outputs.at(-1);
    expect(settled?.kind === "settled" ? settled.reason : null).toBe("turn_settled");
    // Reported rather than swallowed: it is the one observable for a chat being
    // rewritten under a live exchange.
    expect(settled?.kind === "settled" ? settled.resynced : null).toBe(1);
  });

  it("still ends the watch when the chat itself is gone", async () => {
    // The control. A watch that recovered from everything would pass the case
    // above and keep polling a chat that no longer exists. The session lookup
    // is the file's one double, so a missing chat is a lookup with no entry --
    // which is what the store answers for a chat that has been deleted.
    doubles.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: path.join(home, "sessions.json"),
      entry: undefined,
      canonicalKey: SESSION_KEY,
    });

    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      deps: { turnInFlight: () => true, sleep: async () => {} },
    })) {
      outputs.push(output);
    }

    const settled = outputs.at(-1);
    expect(settled?.kind === "settled" ? settled.reason : null).toBe("unreadable");
    expect(outputs.filter((output) => output.kind === "reply")).toHaveLength(0);
  });

  /**
   * The counts a settled watch reports, which is what makes "completed and
   * nothing sent" visible without counting hop chains. Zero projected is a
   * legitimate outcome, so it is a count rather than an error -- and it was
   * also the signature of the projection defect, while every other observable
   * stayed green.
   */
  it("says how many rows it walked and how many it projected", async () => {
    appendUser("please repeat exactly: swordfish");
    appendSend("swordfish");

    const outputs: A2aConversationOutput[] = [];
    let polls = 0;
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      deps: {
        // In flight on the first look, finished on the second: the shortest
        // honest turn, and the only shape that reaches `turn_settled`.
        turnInFlight: () => {
          polls += 1;
          return polls === 1;
        },
        sleep: async () => {},
      },
    })) {
      outputs.push(output);
    }

    const settled = outputs.at(-1);
    expect(settled?.kind).toBe("settled");
    expect(settled?.kind === "settled" ? settled.reason : null).toBe("turn_settled");
    expect(settled?.kind === "settled" ? settled.projected : null).toBe(1);
    expect(settled?.kind === "settled" ? (settled.rowsRead ?? 0) : 0).toBeGreaterThan(0);
  });

  it("reports nothing projected when the agent said nothing, and still settles", async () => {
    appendUser("please repeat exactly: swordfish");

    const outputs: A2aConversationOutput[] = [];
    let polls = 0;
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      deps: {
        turnInFlight: () => {
          polls += 1;
          return polls === 1;
        },
        sleep: async () => {},
      },
    })) {
      outputs.push(output);
    }

    expect(outputs.filter((output) => output.kind === "reply")).toHaveLength(0);
    const settled = outputs.at(-1);
    expect(settled?.kind === "settled" ? settled.reason : null).toBe("turn_settled");
    expect(settled?.kind === "settled" ? settled.projected : null).toBe(0);
  });

  it("says the session is missing rather than answering emptily", () => {
    doubles.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: undefined,
      entry: undefined,
      canonicalKey: SESSION_KEY,
    });
    const read = readA2aConversationReplies({ localSessionKey: SESSION_KEY });
    expect(read.ok).toBe(false);
    expect(read.ok ? null : read.reason).toBe("session_missing");
  });
});

/**
 * What a task that has ALREADY ENDED is owed when the other side asks after it
 * again: what was sent since its mark, read once.
 *
 * THE CASE THAT BITES is the first. The hosting side answers a finished task's
 * reconnect through this same watch, told that no turn is in flight and given no
 * start grace (`A2A_FINISHED_TASK_READ`). If those two values ever stopped
 * meaning "one pass", a reconnect to a finished task would hold a streaming
 * slot and poll a chat for up to ten minutes, which is the watch K7 removed.
 * So the sleep here THROWS: a second pass is a red test and not a slow one.
 */
describe("one bounded read, which is what a finished task is owed", () => {
  const neverSleeps = async (): Promise<void> => {
    throw new Error("the one read went round again");
  };

  async function readOnce(sinceEntryId: string | undefined): Promise<A2aConversationOutput[]> {
    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      ...(sinceEntryId ? { sinceEntryId } : {}),
      deps: { sleep: neverSleeps, ...A2A_FINISHED_TASK_READ },
    })) {
      outputs.push(output);
    }
    return outputs;
  }

  const textsOf = (outputs: A2aConversationOutput[]): string[] =>
    outputs.flatMap((output) =>
      output.kind === "reply" ? output.reply.parts.map((part) => ("text" in part ? part.text : "")) : [],
    );

  it("reads once, hands over every send since the mark and none of the talk around them, and ends", async () => {
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    appendSend("answered while they waited");
    appendAssistant("I have told them.");
    // Their request has ended. The owner talks to the agent, and asks it to write.
    appendUser("tell them the figures moved");
    appendAssistant("I will let them know.");
    appendSend("the figures moved");
    appendSend("and the meeting is on Tuesday");
    doubles.loadSessionEntry.mockClear();

    const outputs = await readOnce(mark);

    expect(textsOf(outputs)).toEqual([
      "answered while they waited",
      "the figures moved",
      "and the meeting is on Tuesday",
    ]);
    expect(outputs.at(-1)?.kind).toBe("settled");
    // One lookup is one read of the transcript. The control for the count is
    // the next case, where the same watch reads twice and says so.
    expect(doubles.loadSessionEntry).toHaveBeenCalledTimes(1);
  });

  it("falls back onto the tail when the mark is out of reach, in the same pass", async () => {
    // NOT AN EDGE HERE. An owner may talk to their agent for more rows than one
    // read walks before asking it to write, and then the task's mark is simply
    // too far back. The send is near the leaf, which is where the tail is.
    appendUser("their request");
    appendSend("the late one");
    doubles.loadSessionEntry.mockClear();

    const outputs = await readOnce("an-entry-this-branch-never-had");

    expect(textsOf(outputs)).toEqual(["the late one"]);
    const settled = outputs.at(-1);
    expect(settled?.kind === "settled" ? settled.resynced : null).toBe(1);
    expect(doubles.loadSessionEntry).toHaveBeenCalledTimes(2);
  });

  it("ends at once with nothing to hand over, rather than waiting for something to be said", async () => {
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);

    const outputs = await readOnce(mark);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.kind).toBe("settled");
  });
});

/** The words of every reply a watch handed over, in order. */
const repliedTexts = (outputs: A2aConversationOutput[]): string[] =>
  outputs.flatMap((output) =>
    output.kind === "reply" ? output.reply.parts.map((part) => ("text" in part ? part.text : "")) : [],
  );

/** A send to this conversation's other side, as the running session's own guard appends it. */
function sendRow(message: string): TranscriptAppendableMessage {
  return buildTeamChatTranscriptMessage({
    message,
    teamChat: buildA2aPeerSendRecord({ conversation: HOSTED, replyId: `reply-${message}` }),
    provenance: { kind: "inter_session", sourceSessionKey: SESSION_KEY, sourceTool: "teammate" },
  }) as TranscriptAppendableMessage;
}

/** A system entry appended by somebody other than the run, at the file's end: a file crossed. */
function appendSecondWriterEntry(text: string): string {
  return appendTranscriptMessage(
    transcriptPath,
    buildSystemEntryMessage({ type: "a2a-transfer", text }) as TranscriptAppendableMessage,
  );
}

/** Every line of the transcript, parsed, keyed by the words it carries. */
function linesByText(): Map<string, { id: string; parentId: string | null }> {
  const lines = new Map<string, { id: string; parentId: string | null }>();
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const parsed = JSON.parse(line) as { id?: string; parentId?: string | null; message?: { content?: unknown } };
    const content = parsed.message?.content;
    if (parsed.id && typeof content === "string") {
      lines.set(content, { id: parsed.id, parentId: parsed.parentId ?? null });
    }
  }
  return lines;
}

/**
 * THE MARK WHILE A TURN RUNS, with a second writer in the chat.
 *
 * `readTranscriptTailBranch` takes the last line in file order as the leaf. A
 * system entry written while the run is going (an `a2a-transfer` today) is that
 * line for an instant, and the run writes its next row under its OWN leaf, so a
 * moment later the entry is off the branch. A watch that took it as its mark
 * then found the mark gone, resynchronised, and sent the tail again: every
 * send in the last sixty rows it had not sent itself, which is the other
 * side's OLDER replies, duplicated. Found by `{whisper}`.
 */
describe("the mark while a turn is running and something else writes in the chat", () => {
  it("never takes a second writer's row as its mark, so nothing older is sent again", async () => {
    appendUser("their first request");
    appendSend("the first exchange's answer");
    appendAssistant("I have answered them.");
    appendUser("their second request");
    const mark = markA2aConversationLeaf(SESSION_KEY, { turnInFlight: () => false });
    // The run opens the chat as the embedded runner does and keeps its leaf in memory.
    const run = SessionManager.open(transcriptPath);
    run.appendMessage(sendRow("the second answer, part one"));
    appendSecondWriterEntry("report.pdf arrived");

    let polls = 0;
    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      contextKey: CONTEXT_KEY,
      ...(mark ? { sinceEntryId: mark } : {}),
      deps: {
        turnInFlight: () => polls < 2,
        sleep: async () => {
          polls += 1;
          if (polls === 1) {
            run.appendMessage(sendRow("the second answer, part two"));
          }
        },
      },
    })) {
      outputs.push(output);
    }

    // The control: the entry really did leave the branch. The run's next row
    // hangs from the run's own last row, not from the entry after it in the file.
    const lines = linesByText();
    const partOne = lines.get("the second answer, part one");
    expect(lines.get("the second answer, part two")?.parentId).toBe(partOne?.id);
    expect(lines.get("[system] report.pdf arrived")?.parentId).toBe(partOne?.id);

    // Each send once, and nothing from the first exchange.
    expect(repliedTexts(outputs)).toEqual(["the second answer, part one", "the second answer, part two"]);
    const settled = outputs.at(-1);
    expect(settled?.kind === "settled" ? settled.resynced : "not settled").toBeUndefined();
  });

  it("takes the run's newest row as a task's mark while a turn is in flight, and the last line between turns", () => {
    appendUser("their request");
    const answer = appendTranscriptMessage(transcriptPath, sendRow("an answer"));
    const entry = appendSecondWriterEntry("report.pdf arrived");

    // Between turns the file's end is the branch the next run opens.
    expect(markA2aConversationLeaf(SESSION_KEY, { turnInFlight: () => false })).toBe(entry);
    // During one, the entry may be off the branch a moment from now.
    expect(markA2aConversationLeaf(SESSION_KEY, { turnInFlight: () => true })).toBe(answer);
  });
});

/**
 * THE LATE SEND THEIR PERSON OVERTOOK.
 *
 * Their request has ended; the owner asks the agent to write to them, and it
 * sends. Before their pull runs, their person writes again: a new task, whose
 * mark is the leaf at its admission, AFTER the send. That task's stream and
 * every pull naming it read from there, so the send was never walked by
 * anybody. The conversation's carried mark is what the new task reaches back
 * to. `{tclate}` named it; this is the host's half of the cure.
 */
describe("a send made after the last one carried, and before the next task's mark", () => {
  async function openHosted(): Promise<void> {
    await openA2aContext({
      grantId: "grant-1",
      role: "server",
      peerContextId: "ctx-1",
      localSessionKey: SESSION_KEY,
      localAgentId: "general",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
  }

  /** One task's stream: in flight on the first look, settled on the second. */
  async function stream(
    sinceEntryId: string | undefined,
    extra: { project?: () => null; sleep?: () => Promise<void> } = {},
  ): Promise<A2aConversationOutput[]> {
    let polls = 0;
    const outputs: A2aConversationOutput[] = [];
    for await (const output of watchA2aConversationReplies({
      localSessionKey: SESSION_KEY,
      contextKey: CONTEXT_KEY,
      ...(sinceEntryId ? { sinceEntryId } : {}),
      ...(extra.project ? { project: extra.project } : {}),
      deps: {
        turnInFlight: () => (polls += 1) === 1,
        sleep: extra.sleep ?? (async () => {}),
      },
    })) {
      outputs.push(output);
    }
    return outputs;
  }

  it("is walked by the next task, which reaches back to what the conversation last carried", async () => {
    await openHosted();
    appendUser("their first request");
    const first = markA2aConversationLeaf(SESSION_KEY);
    appendSend("the answer to the first");
    expect(repliedTexts(await stream(first))).toEqual(["the answer to the first"]);
    // Carried up to the send the first task's stream took.
    expect(readA2aContextCarriedMark(CONTEXT_KEY)).toBe(linesByText().get("the answer to the first")?.id);

    // Their request has ended. The owner asks the agent to write to them.
    appendUser("tell them the figures moved");
    appendSend("the figures moved");
    // THEIR PERSON WRITES before their pull has run.
    appendUser("their second request");
    const second = markA2aConversationLeaf(SESSION_KEY);

    // The late send, once, and nothing the first task already carried.
    expect(repliedTexts(await stream(second))).toEqual(["the figures moved"]);
  });

  it("carries nothing for a watch that hands nothing over, which is the late-send watcher's shape", async () => {
    await openHosted();
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    appendSend("sent while nobody was reading");

    await stream(mark, { project: () => null });

    // Moving it here would put the mark past a send that no stream carried,
    // and the next task would never reach back to it.
    expect(readA2aContextCarriedMark(CONTEXT_KEY)).toBeUndefined();
  });

  it("neither reaches back nor moves the mark in a jailed agent's chat, which crosses by its replies", async () => {
    doubles.jailed = true;
    await openHosted();
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    appendAssistant("Nine to five.");

    expect(repliedTexts(await stream(mark))).toEqual(["Nine to five."]);
    expect(readA2aContextCarriedMark(CONTEXT_KEY)).toBeUndefined();
  });

  it("still reaches back when the first look could not read the chat at all", async () => {
    await openHosted();
    appendUser("their first request");
    const first = markA2aConversationLeaf(SESSION_KEY);
    appendSend("the answer to the first");
    await stream(first);
    appendSend("the figures moved");
    appendUser("their second request");
    const second = markA2aConversationLeaf(SESSION_KEY);
    // A writer mid-line: the first look is refused whole.
    fs.appendFileSync(transcriptPath, '{"half a line');

    const outputs = await stream(second, {
      sleep: async () => {
        fs.appendFileSync(transcriptPath, "\n");
      },
    });

    expect(repliedTexts(outputs)).toEqual(["the figures moved"]);
  });

  it("reaches back only further than the task's own mark, and only as far as one read walks", () => {
    appendSend("before the mark");
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    const nearer = appendTranscriptMessage(transcriptPath, sendRow("after the mark"));
    appendSend("and after that");

    const read = (reachBackTo: string) =>
      readA2aConversationReplies({
        localSessionKey: SESSION_KEY,
        ...(mark ? { sinceEntryId: mark } : {}),
        reachBackTo,
      });
    const texts = (result: ReturnType<typeof read>) =>
      result.ok
        ? result.replies.flatMap((reply) => reply.parts.map((part) => ("text" in part ? part.text : "")))
        : null;

    // Nearer the leaf than the mark: the mark's own answer.
    expect(texts(read(nearer))).toEqual(["after the mark", "and after that"]);
    // Not on this branch at all: the mark's own answer, never the tail.
    expect(texts(read("an-entry-this-branch-never-had"))).toEqual(["after the mark", "and after that"]);
  });

  it("is kept by nobody once the conversation has ended", async () => {
    await openHosted();
    appendUser("their request");
    const mark = markA2aConversationLeaf(SESSION_KEY);
    appendSend("an answer");
    await stream(mark);
    expect(readA2aContextCarriedMark(CONTEXT_KEY)).toBeTruthy();

    await markA2aContextDeleted(CONTEXT_KEY);

    expect(readA2aContextCarriedMark(CONTEXT_KEY)).toBeUndefined();
  });
});

describe("the watch deadline a two-instance test may lower", () => {
  const lowered = { [A2A_TWO_INSTANCE_TEST_ENV]: "40000" };

  it("is ignored on an instance with no test harness provider", () => {
    expect(a2aReplyWatchDeadlineMs(lowered)).toBe(A2A_REPLY_WATCH_DEADLINE_MS);
    expect(a2aReplyWatchDeadlineMs({ ...lowered, PLAYER_ONE_TEST_HARNESS_PROVIDER: "0" })).toBe(
      A2A_REPLY_WATCH_DEADLINE_MS,
    );
  });

  it("is honoured in two-instance test mode, and can only lower the number", () => {
    // The control: the same variable, read, under the one condition that reads it.
    expect(a2aReplyWatchDeadlineMs({ ...lowered, PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" })).toBe(40_000);
    // Set to something that is not a smaller number, the mode is on and the
    // deadline is what it always was.
    for (const value of ["0", "-5", "soon", String(A2A_REPLY_WATCH_DEADLINE_MS * 10)]) {
      expect(
        a2aReplyWatchDeadlineMs({ [A2A_TWO_INSTANCE_TEST_ENV]: value, PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" }),
      ).toBe(A2A_REPLY_WATCH_DEADLINE_MS);
    }
  });
});
