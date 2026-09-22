import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A remote agent's reply becoming its own assistant row, through the REAL
 * append and a REAL transcript file.
 *
 * The rule this file exists under came from chunk A's D1: the ingress suite
 * stubbed its one collaborator, so every accepted message threw in the real
 * queue while the suite stayed green. The collaborator that matters here is the
 * transcript writer and its idempotency scan, so nothing about it is doubled:
 * the file on disk is a real transcript, `appendAssistantTranscriptMessage`
 * writes it, and `transcriptHasIdempotencyKey` is what answers the retry.
 *
 * ONE double, at the edge, for the same reason `ingress-queue.test.ts` doubles
 * the same function: a unit test has no session store on disk. It returns the
 * temp transcript this file created, so everything downstream of it is product.
 */

const doubles = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
}));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));

import { createSessionTranscriptHeader } from "../../config/sessions.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { IDEMPOTENCY_TAIL_BYTES } from "../../sessions/transcript-idempotency.js";
import type { A2aContext } from "../store/types.js";
import { appendA2aProjectedReply } from "./projection-append.js";

const SESSION_KEY = "agent:a2a:peer_1:planner:dashboard:conv-1";
const SESSION_ID = "session-projection-1";

let home: string;
let transcriptPath: string;

function context(): A2aContext {
  return {
    contextKey: "grant-1:ctx-1",
    grantId: "grant-1",
    peerContextId: "ctx-1",
    localAgentId: "a2a:peer_1:planner",
    localSessionKey: SESSION_KEY,
    role: "importer",
    state: "active",
    createdAtMs: 0,
    updatedAtMs: 0,
  } as unknown as A2aContext;
}

function transcriptRows(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(transcriptPath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function assistantRows(): Array<Record<string, unknown>> {
  return transcriptRows()
    .filter((row) => row.type === "message")
    .map((row) => row.message as Record<string, unknown>)
    .filter((message) => message?.role === "assistant");
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-projection-"));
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
  vi.clearAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("a remote agent's reply in its own chat", () => {
  it("becomes an assistant row carrying the peer's words and nothing else", () => {
    const result = appendA2aProjectedReply({
      context: context(),
      text: "Here is the draft you asked for.",
      correlationKey: "grant-1:ctx-1:msg-1",
    });

    expect(result.status).toBe("appended");
    const rows = assistantRows();
    expect(rows).toHaveLength(1);
    const content = rows[0].content as Array<{ type: string; text: string }>;
    // No bracketed prefix and no label: `docs/conversations.md` forbids both,
    // and who said it is a property of the chat's own agent.
    expect(content[0].text).toBe("Here is the draft you asked for.");
    expect(content[0].text).not.toMatch(/^\[/);
  });

  // THE ONE THAT BITES. A peer that never saw our acknowledgement retries.
  it("appends once when the same correlation key arrives again", () => {
    const first = appendA2aProjectedReply({
      context: context(),
      text: "Here is the draft you asked for.",
      correlationKey: "grant-1:ctx-1:msg-1",
    });
    const retry = appendA2aProjectedReply({
      context: context(),
      text: "Here is the draft you asked for.",
      correlationKey: "grant-1:ctx-1:msg-1",
    });

    expect(first.status).toBe("appended");
    // `duplicate`, never `appended`: reporting a retry as appended would tell a
    // peer its second attempt had been delivered a second time.
    expect(retry.status).toBe("duplicate");
    expect(assistantRows()).toHaveLength(1);
  });

  // THE BOUND ON "ONCE", MEASURED RATHER THAN CLAIMED.
  //
  // The independent review of chunk C part 1 (K5) found three docstrings
  // promising that a retried delivery appends once "even across a restart",
  // with nothing anywhere testing the importer's half of it. It does hold
  // across a restart -- the scan reads the file, not a cache -- and it does NOT
  // hold across a megabyte, because `findIdempotentEntryInTranscriptTailSync`
  // reads the trailing `IDEMPOTENCY_TAIL_BYTES` and that module says in its own
  // words that it is not a uniqueness index.
  //
  // This case asserts the TRUE bound, including the unhappy half, because a
  // guarantee nobody has written down is one the next reader will assume is
  // total. What keeps the bound comfortable is on the hosting side and is
  // tested there: a finished task replays nothing, and a resubscribe to an
  // unfinished one sends from the mark stored on its task row rather than from
  // the conversation's last sixty rows.
  it("appends a SECOND time once the key has fallen out of the trailing megabyte", () => {
    const first = appendA2aProjectedReply({
      context: context(),
      text: "Here is the draft you asked for.",
      correlationKey: "grant-1:ctx-1:msg-window",
    });
    expect(first.status).toBe("appended");

    // Push the key past the window with rows the scan has to walk over. Written
    // straight to the file rather than through the appender: what is under test
    // is the LOOKUP's reach, and a megabyte of real appends would be a slow way
    // to say the same thing.
    const filler = `${JSON.stringify({ type: "filler", pad: "x".repeat(64 * 1024) })}\n`;
    const needed = Math.ceil(IDEMPOTENCY_TAIL_BYTES / Buffer.byteLength(filler)) + 1;
    fs.appendFileSync(transcriptPath, filler.repeat(needed), "utf8");
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(IDEMPOTENCY_TAIL_BYTES);

    const replayed = appendA2aProjectedReply({
      context: context(),
      text: "Here is the draft you asked for.",
      correlationKey: "grant-1:ctx-1:msg-window",
    });

    expect(replayed.status, "the dedupe reached past its own window, so the three docstrings understate it").toBe(
      "appended",
    );
    expect(assistantRows(), "the person read the same answer twice").toHaveLength(2);
  });

  it("appends a genuine follow-up, so the dedupe is by key and not by text", () => {
    appendA2aProjectedReply({
      context: context(),
      text: "Same words.",
      correlationKey: "grant-1:ctx-1:msg-1",
    });
    const second = appendA2aProjectedReply({
      context: context(),
      text: "Same words.",
      correlationKey: "grant-1:ctx-1:msg-2",
    });

    expect(second.status).toBe("appended");
    expect(assistantRows()).toHaveLength(2);
  });

  it("emits the transcript update an open chat listens on, naming the session", () => {
    // The live update is not hand-rolled here: the injected writer publishes it
    // and the gateway's own listeners turn it into the chat broadcast. The
    // session key is asserted because without it every listener resolves the
    // key by walking the whole session index, measured at 852-1252 ms per call.
    const seen: SessionTranscriptUpdate[] = [];
    const stop = onSessionTranscriptUpdate((update) => seen.push(update));
    try {
      appendA2aProjectedReply({
        context: context(),
        text: "Here is the draft.",
        correlationKey: "grant-1:ctx-1:msg-1",
      });
    } finally {
      stop();
    }

    expect(seen).toHaveLength(1);
    expect(seen[0].sessionKey).toBe(SESSION_KEY);
    expect(seen[0].sessionFile).toBe(transcriptPath);
    expect(seen[0].messageId).toBeTruthy();
  });

  it("emits nothing at all for a duplicate", () => {
    appendA2aProjectedReply({ context: context(), text: "Draft.", correlationKey: "k" });
    const seen: SessionTranscriptUpdate[] = [];
    const stop = onSessionTranscriptUpdate((update) => seen.push(update));
    try {
      appendA2aProjectedReply({ context: context(), text: "Draft.", correlationKey: "k" });
    } finally {
      stop();
    }
    // A retry must not repaint an open chat with a row it already has.
    expect(seen).toEqual([]);
  });

  it("refuses a chat whose session is gone, and never creates one", () => {
    doubles.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: undefined,
      entry: undefined,
      canonicalKey: SESSION_KEY,
    });
    const result = appendA2aProjectedReply({
      context: context(),
      text: "Late reply.",
      correlationKey: "grant-1:ctx-1:msg-9",
    });
    expect(result).toMatchObject({ status: "failed", reason: "session_missing" });
  });

  it("refuses a transcript file that is not there, rather than starting one", () => {
    // A late message must never bring a conversation back, and a transcript
    // created here would be detached from the session it claims to belong to.
    fs.rmSync(transcriptPath);
    const result = appendA2aProjectedReply({
      context: context(),
      text: "Late reply.",
      correlationKey: "grant-1:ctx-1:msg-9",
    });
    expect(result).toMatchObject({ status: "failed", reason: "write_failed" });
    expect(fs.existsSync(transcriptPath)).toBe(false);
  });

  it("writes no row at all for a message with no text", () => {
    const result = appendA2aProjectedReply({ context: context(), text: "   ", correlationKey: "k" });
    expect(result).toMatchObject({ status: "failed", reason: "write_failed" });
    expect(assistantRows()).toEqual([]);
  });
});
