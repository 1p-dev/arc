/**
 * A Fast voice `ask_agent` turn carries the more outside of who started the call and who is speaking on it
 * (T-inside-rule, item 23). It is a typed system entry, which with no stamp of its own would continue the chat's last
 * turn, the operator's in their own chat: so it is always stamped. A call recorded as `api` (an app no owner opened)
 * gives `api`, a phone leg gives `contact`, and a call whose starter nothing recorded is `api`, outside.
 */
import { describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { type AskAgentDeps, askAgentFromVoice, voiceAskOrigin } from "./fast-voice-ask-agent.js";
import type { VoiceSessionRecord } from "./sessions.js";

const base = {
  agentId: "ada",
  instanceId: "attempt-1",
  realtimeMode: true,
  realtimeProvider: "openai",
} as const;

function callOf(callId: string, extra: Partial<VoiceSessionRecord>): VoiceSessionRecord {
  return {
    ...base,
    callId,
    sessionKey: `agent:ada:voice:${callId}`,
    transport: "browser",
    ...extra,
  } as VoiceSessionRecord;
}

async function askedOrigin(call: VoiceSessionRecord): Promise<MessageOrigin | undefined> {
  const run = vi.fn(async (_params: { inputProvenance?: { origin?: MessageOrigin } }) => ({ runId: "run-1" }));
  const deps: AskAgentDeps = {
    subagent: {
      run,
      waitForRun: vi.fn(async () => ({ status: "ok" })),
      getSessionMessages: vi.fn(async () => ({ messages: [] })),
    } as unknown as AskAgentDeps["subagent"],
    getVoiceSession: vi.fn(() => call) as unknown as AskAgentDeps["getVoiceSession"],
    isHostedChat: vi.fn(async () => false),
  };
  await askAgentFromVoice({ call, toolCallId: "tc-1", request: "Start a coding harness" }, deps);
  const provenance = run.mock.calls[0]?.[0].inputProvenance;
  expect(provenance).toMatchObject({ kind: "internal_system" });
  return provenance?.origin;
}

describe("the origin of a Fast voice request", () => {
  it("the operator's own browser call is the operator's", async () => {
    expect(await askedOrigin(callOf("c-op", { startedByOrigin: "operator" }))).toBe("operator");
  });

  it("a call recorded as api (an app no owner opened) is api", async () => {
    expect(await askedOrigin(callOf("c-app", { startedByOrigin: "api" }))).toBe("api");
  });

  it("a call whose starter nothing recorded is api, never the chat's last turn's", async () => {
    expect(await askedOrigin(callOf("c-none", {}))).toBe("api");
  });

  it("a phone leg is a contact's, whoever started the call", async () => {
    expect(await askedOrigin(callOf("c-phone", { startedByOrigin: "operator", transport: "telephony" }))).toBe(
      "contact",
    );
  });

  it("is the more outside of starter and speaker", () => {
    expect(voiceAskOrigin({ startedByOrigin: "operator", transport: "browser" })).toBe("operator");
    expect(voiceAskOrigin({ startedByOrigin: "api", transport: "telephony" })).toBe("contact");
    expect(voiceAskOrigin({ startedByOrigin: "remote", transport: "browser" })).toBe("remote");
  });
});
