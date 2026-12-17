import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { harnessConversationOf } from "./conversation.js";

// What each harness's request names as its own conversation, read the way the live check of 23 Nov 2026 saw it
// (fold:div-example-runtime `inbox/2026-11-23-harness-session-ids-live-check.md`): Claude Code 2.1.328 sends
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

  it("reads Kimi Code's prompt_cache_key from its body, the ACP session id with its underscore", () => {
    const kimi = "session_d249cab9-f621-4f05-9bc5-76da9baa063e";
    expect(harnessConversationOf("kimi", { headers: {}, body: { prompt_cache_key: kimi, messages: [] } })).toBe(kimi);
    // No session header: a header of that name is not where Kimi Code names it.
    expect(
      harnessConversationOf("kimi", { headers: { "x-session-id": kimi }, body: { messages: [] } }),
    ).toBeUndefined();
    expect(harnessConversationOf("kimi", { headers: {}, body: { prompt_cache_key: 42 } })).toBeUndefined();
  });

  it("reads OpenCode's x-session-id header, and no body field", () => {
    const opencode = "ses_df52cc2cfffe9dZhBXLrkgw4hC";
    expect(harnessConversationOf("opencode", { headers: { "x-session-id": opencode }, body: {} })).toBe(opencode);
    expect(harnessConversationOf("opencode", { headers: {}, body: { prompt_cache_key: opencode } })).toBeUndefined();
  });

  it("pins Gemini CLI and Copilot CLI by their key alone: nothing on their wire names the conversation", () => {
    // Gemini's one stable header is the installation's, shared by every session in its home; Copilot's request id is
    // new on each request (round 2 of the live check, 24 Nov 2026).
    const withIds = {
      headers: { "x-gemini-api-privileged-user-id": "fc48c557-b193-422b-b552-5c57566b7e7f", "x-request-id": "r-1" },
      body: { prompt_cache_key: SESSION },
    };
    expect(harnessConversationOf("gemini", withIds)).toBeUndefined();
    expect(harnessConversationOf("copilot", withIds)).toBeUndefined();
  });

  it("pins an unknown harness, Pi included, by its key alone", () => {
    const withIds = {
      headers: { "x-claude-code-session-id": SESSION, "x-session-id": SESSION },
      body: { ...claudeBody(), prompt_cache_key: SESSION },
    };
    expect(harnessConversationOf("pi", withIds)).toBeUndefined();
    expect(harnessConversationOf(undefined, withIds)).toBeUndefined();
  });
});

describe("the session-id field on the harness definitions", () => {
  it("is declared by the harnesses whose id the live check proved: Claude Code, Kimi Code and OpenCode", () => {
    const declaring = HARNESS_IDS.filter((id) => HARNESSES[id].endpoint?.sessionId !== undefined);
    expect(declaring).toEqual(["claude", "kimi", "opencode"]);
    expect(HARNESSES.kimi.endpoint?.sessionId).toEqual([{ from: "body", field: ["prompt_cache_key"] }]);
    expect(HARNESSES.opencode.endpoint?.sessionId).toEqual([{ from: "header", name: "x-session-id" }]);
    expect(HARNESSES.claude.endpoint?.sessionId).toEqual([
      { from: "body-json", field: ["metadata", "user_id"], key: "session_id" },
      { from: "header", name: "x-claude-code-session-id" },
    ]);
  });
});
