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
    openclawSystem: { type: "system-notice" },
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
});
