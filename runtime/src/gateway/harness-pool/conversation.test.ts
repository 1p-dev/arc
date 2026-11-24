import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { harnessConversationOf } from "./conversation.js";

// What each harness's request names as its own conversation, read the way the live check of 23 Nov 2026 saw it
// (fold:div-arc-runtime `inbox/2026-11-23-harness-session-ids-live-check.md`): Claude Code 2.1.328 sends
// `metadata.user_id` as a JSON string holding `session_id`, and the same id in `x-claude-code-session-id`. Codex sends a
// stable `prompt_cache_key` and `session-id`, but its title calls start new ids, so it is pinned by its key alone
// (Frank, 24 Nov 00:28). Every other harness is pinned by its key alone until its id is proven (Frank, 24 Nov 00:33).

const SESSION = "5c589462-0b7e-4f0e-9d0a-6b1f2c3d4e5f";

function claudeBody(sessionId: string | null = SESSION): Record<string, unknown> {
  return {
    model: "claude-opus-5-5",
    messages: [],
    metadata: {
      user_id: JSON.stringify({
        device_id: "7fcd".repeat(16),
        account_uuid: "",
        ...(sessionId ? { session_id: sessionId } : {}),
      }),
    },
  };
}

describe("harnessConversationOf", () => {
  it("reads Claude Code's session id from metadata.user_id", () => {
    expect(harnessConversationOf("claude", { headers: {}, body: claudeBody() })).toBe(SESSION);
  });

  it("reads Claude Code's session id from its header when the body names none", () => {
    expect(
      harnessConversationOf("claude", {
        headers: { "x-claude-code-session-id": SESSION },
        body: { model: "claude-opus-5-5", messages: [] },
      }),
    ).toBe(SESSION);
  });

  it("gives a Claude Code subagent its parent's id: its own agent id is not the conversation", () => {
    expect(
      harnessConversationOf("claude", {
        headers: { "x-claude-code-session-id": SESSION, "x-claude-code-agent-id": "a662e84af3213a505" },
        body: claudeBody(),
      }),
    ).toBe(SESSION);
  });

  it("names no conversation for a Claude Code request that carries no id", () => {
    expect(harnessConversationOf("claude", { headers: {}, body: { messages: [] } })).toBeUndefined();
    expect(harnessConversationOf("claude", { headers: {}, body: claudeBody(null) })).toBeUndefined();
    expect(harnessConversationOf("claude", { headers: {}, body: undefined })).toBeUndefined();
  });

  it("refuses an id that is not one: malformed JSON, a non-string, an empty or oversized or odd value", () => {
    const withUserId = (userId: unknown) => ({ headers: {}, body: { metadata: { user_id: userId } } });
    expect(harnessConversationOf("claude", withUserId("{not json"))).toBeUndefined();
    expect(harnessConversationOf("claude", withUserId(JSON.stringify({ session_id: 42 })))).toBeUndefined();
    expect(harnessConversationOf("claude", withUserId(JSON.stringify({ session_id: "  " })))).toBeUndefined();
    expect(
      harnessConversationOf("claude", withUserId(JSON.stringify({ session_id: "a".repeat(129) }))),
    ).toBeUndefined();
    expect(harnessConversationOf("claude", withUserId(JSON.stringify({ session_id: "a\u0000b" })))).toBeUndefined();
    expect(harnessConversationOf("claude", withUserId(JSON.stringify(["session_id"])))).toBeUndefined();
    expect(harnessConversationOf("claude", withUserId({ session_id: SESSION }))).toBeUndefined();
    expect(
      harnessConversationOf("claude", { headers: { "x-claude-code-session-id": ["a", "b"] }, body: {} }),
    ).toBeUndefined();
  });

  it("pins Codex by its key alone, though its request carries stable ids", () => {
    expect(
      harnessConversationOf("codex", {
        headers: { "session-id": "01a20a86-4e16-7000-8000-000000000000", "thread-id": "01a20a86-4e16" },
        body: { prompt_cache_key: "01a20a86-4e16-7000-8000-000000000000", input: [] },
      }),
    ).toBeUndefined();
  });

  it("pins every harness whose id is not proven by its key alone, and an unknown one too", () => {
    const withIds = {
      headers: { "x-claude-code-session-id": SESSION, "session-id": SESSION },
      body: { ...claudeBody(), prompt_cache_key: SESSION },
    };
    for (const id of HARNESS_IDS.filter((harness) => harness !== "claude")) {
      expect(harnessConversationOf(id, withIds), id).toBeUndefined();
    }
    expect(harnessConversationOf("pi", withIds)).toBeUndefined();
    expect(harnessConversationOf(undefined, withIds)).toBeUndefined();
  });
});

describe("the session-id field on the harness definitions", () => {
  it("is declared by Claude Code alone, the one harness whose id the live check proved", () => {
    const declaring = HARNESS_IDS.filter((id) => HARNESSES[id].endpoint?.sessionId !== undefined);
    expect(declaring).toEqual(["claude"]);
    expect(HARNESSES.claude.endpoint?.sessionId).toEqual([
      { from: "body-json", field: ["metadata", "user_id"], key: "session_id" },
      { from: "header", name: "x-claude-code-session-id" },
    ]);
  });
});
