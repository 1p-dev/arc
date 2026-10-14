import { describe, expect, it, vi } from "vitest";
import { stripSilentAbortedTurn } from "./aborted-turn.js";

const KEY = "typed-input:vapi-1:2:abc";

function fixture(params: { assistantText: string; withInput?: boolean }) {
  const rewriteFile = vi.fn();
  const input = {
    role: "user",
    content: "[system] I would like to",
    idempotencyKey: KEY,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "system-notice" },
  };
  const aborted = { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: params.assistantText }] };
  const session = {
    agent: {
      state: {
        messages: [
          { role: "user", content: "earlier" },
          ...(params.withInput === false ? [] : [input]),
          aborted,
        ] as unknown[],
      },
    },
    sessionManager: {
      fileEntries: [
        { type: "session", id: "root" },
        { type: "message", id: "earlier", parentId: "root", message: { role: "user", content: "earlier" } },
        ...(params.withInput === false ? [] : [{ type: "message", id: "input", parentId: "earlier", message: input }]),
        {
          type: "message",
          id: "aborted",
          parentId: params.withInput === false ? "earlier" : "input",
          message: aborted,
        },
      ],
      byId: new Map([
        ["earlier", { id: "earlier" }],
        ["input", { id: "input" }],
        ["aborted", { id: "aborted" }],
      ]),
      leafId: "aborted",
      _rewriteFile: rewriteFile,
    },
  };
  return { session, rewriteFile };
}

/**
 * A phone turn after the 2026-09-03 ruling: the caller's words are an ordinary
 * user message with no idempotency key, appended by the run that is about to be
 * abandoned. `boundary` is what the runner reads the instant before the turn
 * dispatches, so the row AT it is this run's own input.
 */
function phoneFixture(params: { assistantText: string; withSteer?: boolean }) {
  const rewriteFile = vi.fn();
  const earlier = { role: "user", content: "earlier" };
  const input = { role: "user", content: [{ type: "text", text: "Sender (untrusted metadata):\n\nI would like to" }] };
  const steer = { role: "user", content: [{ type: "text", text: "check the diary first" }] };
  const aborted = { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: params.assistantText }] };
  const joined = params.withSteer === true;
  const session = {
    agent: { state: { messages: [earlier, input, ...(joined ? [steer] : []), aborted] as unknown[] } },
    sessionManager: {
      fileEntries: [
        { type: "session", id: "root" },
        { type: "message", id: "earlier", parentId: "root", message: earlier },
        { type: "message", id: "input", parentId: "earlier", message: input },
        ...(joined ? [{ type: "message", id: "steer", parentId: "input", message: steer }] : []),
        { type: "message", id: "aborted", parentId: joined ? "steer" : "input", message: aborted },
      ],
      byId: new Map(["earlier", "input", ...(joined ? ["steer"] : []), "aborted"].map((id) => [id, { id }] as const)),
      leafId: "aborted",
      _rewriteFile: rewriteFile,
    },
  };
  // The run appended the caller's words and everything after them: message 1
  // in the state, entry 2 in the file, where the session header sits in front.
  const boundary = { messageIndex: 1, fileEntryIndex: 2 };
  return { session, rewriteFile, boundary };
}

describe("stripSilentAbortedTurn", () => {
  it("removes the empty aborted reply and the turn's own input from state and file, and rewrites once", () => {
    const { session, rewriteFile } = fixture({ assistantText: "" });
    expect(stripSilentAbortedTurn({ session: session as never, inputIdempotencyKey: KEY })).toEqual({
      assistant: true,
      input: true,
    });
    expect(session.agent.state.messages).toEqual([{ role: "user", content: "earlier" }]);
    expect(session.sessionManager.fileEntries.map((entry) => entry.id)).toEqual(["root", "earlier"]);
    expect(session.sessionManager.byId.has("input")).toBe(false);
    expect(session.sessionManager.byId.has("aborted")).toBe(false);
    expect(session.sessionManager.leafId).toBe("earlier");
    expect(rewriteFile).toHaveBeenCalledTimes(1);
  });

  it("leaves a turn that had spoken exactly as it is", () => {
    const { session, rewriteFile } = fixture({ assistantText: "One moment, let me" });
    expect(stripSilentAbortedTurn({ session: session as never, inputIdempotencyKey: KEY })).toEqual({
      assistant: false,
      input: false,
    });
    expect(session.agent.state.messages).toHaveLength(3);
    expect(session.sessionManager.fileEntries).toHaveLength(4);
    expect(session.sessionManager.leafId).toBe("aborted");
    expect(rewriteFile).not.toHaveBeenCalled();
  });

  it("removes only the aborted reply when the input key is unknown, and never an earlier user turn", () => {
    const { session } = fixture({ assistantText: "" });
    expect(stripSilentAbortedTurn({ session: session as never, inputIdempotencyKey: undefined })).toEqual({
      assistant: true,
      input: false,
    });
    expect(session.agent.state.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "user"]);
    expect(session.sessionManager.leafId).toBe("input");
    const bare = fixture({ assistantText: "", withInput: false });
    expect(stripSilentAbortedTurn({ session: bare.session as never, inputIdempotencyKey: KEY })).toEqual({
      assistant: true,
      input: false,
    });
    expect(bare.session.agent.state.messages).toEqual([{ role: "user", content: "earlier" }]);
  });

  // The provider cancels at every pause and re-sends the whole utterance on
  // the next request, so an abandoned partial is noise, not history.
  it("leaves no trace of a phone turn abandoned before a word was spoken", () => {
    const { session, rewriteFile, boundary } = phoneFixture({ assistantText: "" });
    expect(
      stripSilentAbortedTurn({
        session: session as never,
        inputIdempotencyKey: undefined,
        turnInputBoundary: boundary,
      }),
    ).toEqual({ assistant: true, input: true });
    expect(session.agent.state.messages).toEqual([{ role: "user", content: "earlier" }]);
    expect(session.sessionManager.fileEntries.map((entry) => entry.id)).toEqual(["root", "earlier"]);
    expect(session.sessionManager.byId.has("input")).toBe(false);
    expect(session.sessionManager.leafId).toBe("earlier");
    expect(rewriteFile).toHaveBeenCalledTimes(1);
  });

  it("keeps a phone turn that had already spoken, partial reply and interrupted mark and all", () => {
    const { session, rewriteFile, boundary } = phoneFixture({ assistantText: "I can book that for" });
    expect(
      stripSilentAbortedTurn({
        session: session as never,
        inputIdempotencyKey: undefined,
        turnInputBoundary: boundary,
      }),
    ).toEqual({ assistant: false, input: false });
    expect(session.agent.state.messages).toHaveLength(3);
    expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
    expect(session.sessionManager.fileEntries).toHaveLength(4);
    expect(session.sessionManager.leafId).toBe("aborted");
    expect(rewriteFile).not.toHaveBeenCalled();
  });

  it("removes only a row this run appended: not an earlier turn, not a steer that joined it", () => {
    // The provider dropped before the prompt landed, so the run appended
    // nothing and the trailing user row is the previous turn's.
    const nothingAppended = phoneFixture({ assistantText: "" });
    expect(
      stripSilentAbortedTurn({
        session: nothingAppended.session as never,
        inputIdempotencyKey: undefined,
        turnInputBoundary: { messageIndex: 3, fileEntryIndex: 4 },
      }),
    ).toEqual({ assistant: true, input: false });
    expect(nothingAppended.session.agent.state.messages).toHaveLength(2);
    expect(nothingAppended.session.sessionManager.leafId).toBe("input");

    // A message that joined the turn after the caller's words is not the
    // turn's input, and the caller's own row is no longer the trailing one:
    // both survive.
    const steered = phoneFixture({ assistantText: "", withSteer: true });
    expect(
      stripSilentAbortedTurn({
        session: steered.session as never,
        inputIdempotencyKey: undefined,
        turnInputBoundary: steered.boundary,
      }),
    ).toEqual({ assistant: true, input: false });
    expect(steered.session.agent.state.messages).toHaveLength(3);
    expect(steered.session.sessionManager.fileEntries.map((entry) => entry.id)).toEqual([
      "root",
      "earlier",
      "input",
      "steer",
    ]);
    expect(steered.session.sessionManager.leafId).toBe("steer");
  });

  // Every other surface is unchanged: an ordinary chat never sets the option
  // that reaches this function, and a typed-entry turn still goes by its key,
  // which the boundary never widens.
  it("goes by the input key when the turn has one, whatever the boundary says", () => {
    const { session } = fixture({ assistantText: "" });
    expect(
      stripSilentAbortedTurn({
        session: session as never,
        inputIdempotencyKey: KEY,
        turnInputBoundary: { messageIndex: 0, fileEntryIndex: 1 },
      }),
    ).toEqual({ assistant: true, input: true });
    // The keyed row went and the earlier turn stayed, though the boundary
    // pointed straight at it.
    expect(session.agent.state.messages).toEqual([{ role: "user", content: "earlier" }]);
    expect(session.sessionManager.leafId).toBe("earlier");
  });
});
