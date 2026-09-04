import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../sessions.js";
import type { PhoneLineControlOutcome } from "./control.js";
import {
  endTelephonyCall,
  notifyProviderEndedCall,
  outcomeForProviderReason,
  TELEPHONY_OUTCOME_BY_REASON,
  TELEPHONY_OUTCOME_PROVIDER_ENDED,
  TELEPHONY_OUTCOME_PROVIDER_REFUSED,
  TELEPHONY_OUTCOME_TIME_LIMIT,
  TERMINATOR_MESSAGE,
} from "./exit.js";

/**
 * The operator pressed Hang up on mai (2026-09-03, call 01a0683c); Vapi
 * answered 400 to "end"; the chat closed the call as "operator-hung-up" and
 * the phone stayed up. The ended card must say the provider refused, and the
 * journal must carry the provider's own words, bounded.
 */
function session(): VoiceSessionRecord {
  return {
    agentId: "main",
    sessionKey: "agent:main:main",
    callId: "call-1",
    instanceId: "inst-1",
    transport: "telephony",
    startedAt: 1,
    lastActivityAt: 1,
    metadata: {
      lineId: "line_1",
      provider: "vapi",
      direction: "inbound",
      controlUrl: "https://x.vapi.ai/call-1/control",
    },
  } as unknown as VoiceSessionRecord;
}

function deps(control: { ok: boolean; status?: number; response?: string; error?: string }) {
  const recorded: unknown[] = [];
  return {
    recorded,
    deps: {
      getPhoneLine: () => ({
        lineId: "line_1",
        control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
      }),
      runPhoneLineControl: vi.fn(async () =>
        control.ok
          ? { ok: true as const, status: 200, response: "" }
          : {
              ok: false as const,
              error: control.error ?? "refused",
              status: control.status,
              response: control.response,
            },
      ),
      endVoiceSession: () => session(),
      recordVoiceCallEnded: (_ended: unknown, options: unknown) => {
        recorded.push(options);
      },
      endCallRecord: () => undefined,
      findOpenCall: () => undefined,
      // The call stays registered while the provider is asked.
      getVoiceSession: () => session(),
    } as never,
  };
}

describe("ending a telephone call when the provider refuses", () => {
  it("records the refused outcome on the ended marker instead of a clean end", async () => {
    const { deps: d, recorded } = deps({
      ok: false,
      status: 400,
      response: '{"message":"call is not active"}',
      error: 'The provider answered 400 to "end".',
    });
    const result = await endTelephonyCall({
      session: session(),
      reason: "operator",
      askProvider: true,
      deps: d,
      providerEndWaitMs: 5,
    });
    expect(result.ended).toBe(true);
    expect(result.provider?.ok).toBe(false);
    expect(result.providerEnd).toBe("refused");
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_REFUSED }]);
  });

  it("keeps the reason's outcome when the provider ends the call", async () => {
    const { deps: d, recorded } = deps({ ok: true });
    await endTelephonyCall({ session: session(), reason: "operator", askProvider: true, deps: d });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.operator }]);
  });

  it("keeps the reason's outcome when the provider was not asked", async () => {
    const { deps: d, recorded } = deps({ ok: false, status: 400 });
    await endTelephonyCall({ session: session(), reason: "webhook", deps: d });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.webhook }]);
  });
});

/**
 * mai, 2026-09-04 08:55, calls 01a06b32 and 01a06b33: Vapi ended both on the
 * goodbye's end-call phrase within two seconds, our end request was answered
 * 400 "Not Active" both times, and the operator's handset dropped seconds
 * later on the first. The same 400 is what a refusal looks like, so the exit
 * never concludes "ended" from a 4xx: it confirms through the end-of-call
 * event, retries once, posts the terminator, and only then records a refusal.
 */
const NOT_ACTIVE: PhoneLineControlOutcome = {
  ok: false,
  error: 'The provider answered 400 to "end".',
  status: 400,
  response: '{"error":"Call `call-1` Not Active."}',
};
const ACCEPTED: PhoneLineControlOutcome = { ok: true, status: 200, response: '{"status":"ok"}' };
const SAY_AND_END = { type: "say", content: "{{message}}", endCallAfterSpoken: true };

type ScriptedAnswer = PhoneLineControlOutcome | (() => Promise<PhoneLineControlOutcome>);

function scripted(
  outcomes: ScriptedAnswer[],
  options: { actions?: Record<string, unknown>; live?: VoiceSessionRecord | undefined } = {},
) {
  const recorded: unknown[] = [];
  const posts: Array<{ action: string; vars: Record<string, unknown> }> = [];
  const runPhoneLineControl = vi.fn(async (params: { action: string; vars: Record<string, unknown> }) => {
    posts.push({ action: params.action, vars: params.vars });
    const answer = outcomes[Math.min(posts.length - 1, outcomes.length - 1)];
    return typeof answer === "function" ? await answer() : answer;
  });
  return {
    recorded,
    posts,
    deps: {
      getPhoneLine: () => ({
        lineId: "line_1",
        control: {
          url: "{{controlUrl}}",
          actions: options.actions ?? { end: { type: "end-call" }, "say-and-end": SAY_AND_END },
        },
      }),
      runPhoneLineControl,
      // The call stays registered while the provider is asked; `live` is what the registry answers.
      getVoiceSession: () => ("live" in options ? options.live : session()),
      endVoiceSession: () => session(),
      recordVoiceCallEnded: (_ended: unknown, recordOptions: unknown) => {
        recorded.push(recordOptions);
      },
      endCallRecord: () => undefined,
    } as never,
  };
}

const hangUp = (deps: never, providerEndWaitMs?: number) =>
  endTelephonyCall({
    session: session(),
    reason: "hangup",
    askProvider: true,
    deps,
    ...(providerEndWaitMs === undefined ? {} : { providerEndWaitMs }),
  });

/** A provider that answers `outcome` only after `ms`, the way Vapi answered mai. */
const after = (ms: number, outcome: PhoneLineControlOutcome) => (): Promise<PhoneLineControlOutcome> =>
  new Promise((resolve) => setTimeout(() => resolve(outcome), ms));

describe("ending a telephone call after our own [hangup]: the end protocol", () => {
  it("takes a refused end as nothing on its own, and the provider's end-of-call event within the window as the agent's hang-up", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE]);
    const pending = hangUp(d, 500);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      notifyProviderEndedCall("call-1", { kind: "end-of-call-report", reason: "assistant-said-end-call-phrase" }),
    ).toBe(true);
    const result = await pending;
    expect(result).toMatchObject({
      ended: true,
      providerEnd: "confirmed",
      providerReason: "assistant-said-end-call-phrase",
    });
    expect(posts.map((post) => post.action)).toEqual(["end"]);
    expect(recorded).toEqual([
      { outcome: TELEPHONY_OUTCOME_BY_REASON.hangup, providerReason: "assistant-said-end-call-phrase" },
    ]);
  });

  it("retries the end once when no event arrives, and its acceptance ends the call", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE, ACCEPTED]);
    const result = await hangUp(d, 10);
    expect(result).toMatchObject({ ended: true, providerEnd: "accepted-on-retry", provider: ACCEPTED });
    expect(posts.map((post) => post.action)).toEqual(["end", "end"]);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.hangup }]);
  });

  it("posts the terminator when the retry is refused too: say-and-end with one word, its acceptance ends the call", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE, NOT_ACTIVE, ACCEPTED]);
    const result = await hangUp(d, 10);
    expect(result).toMatchObject({ ended: true, providerEnd: "terminator" });
    expect(posts.map((post) => post.action)).toEqual(["end", "end", "say-and-end"]);
    expect(posts[2]?.vars).toEqual({
      callId: "call-1",
      controlUrl: "https://x.vapi.ai/call-1/control",
      message: TERMINATOR_MESSAGE,
    });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.hangup }]);
  });

  it("counts the event after the terminator as confirmation, whatever the terminator was answered", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE, NOT_ACTIVE, NOT_ACTIVE]);
    const pending = hangUp(d, 300);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Two waits: the first passes without an event; the terminator's wait gets one.
    const notified = await new Promise<boolean>((resolve) => {
      const tick = setInterval(() => {
        if (posts.length === 3) {
          clearInterval(tick);
          resolve(notifyProviderEndedCall("call-1", { kind: "status:ended" }));
        }
      }, 5);
    });
    expect(notified).toBe(true);
    const result = await pending;
    expect(result).toMatchObject({ ended: true, providerEnd: "confirmed" });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.hangup }]);
  });

  it("records the refusal only when the end, the retry, the terminator and both waits all fail", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE, NOT_ACTIVE, NOT_ACTIVE]);
    const result = await hangUp(d, 10);
    expect(result).toMatchObject({ ended: true, providerEnd: "refused", provider: NOT_ACTIVE });
    expect(posts.map((post) => post.action)).toEqual(["end", "end", "say-and-end"]);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_REFUSED }]);
  });

  it("skips the terminator on a recipe without say-and-end, and records the refusal after the retry", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE], { actions: { end: { type: "end-call" } } });
    const result = await hangUp(d, 10);
    expect(result).toMatchObject({ ended: true, providerEnd: "refused" });
    expect(posts.map((post) => post.action)).toEqual(["end", "end"]);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_REFUSED }]);
  });

  it("posts to the freshest control URL the registry holds, not the one captured when the hang-up was scheduled", async () => {
    const live = {
      ...session(),
      metadata: { ...session().metadata, controlUrl: "https://x.vapi.ai/call-1/control-2" },
    };
    const { deps: d, posts } = scripted([ACCEPTED], { live: live as VoiceSessionRecord });
    await hangUp(d, 10);
    expect(posts[0]?.vars.controlUrl).toBe("https://x.vapi.ai/call-1/control-2");
  });

  it("answers false to an event nobody is waiting for, so the webhook ends the call itself", () => {
    expect(notifyProviderEndedCall("call-nobody", { kind: "end-of-call-report" })).toBe(false);
  });
});

describe("the end protocol at mai's own timings (call 01a06b6a, 09:56)", () => {
  // The goodbye at +0; our end answered 400 at +2 s; Vapi's end-of-call
  // report at +6.3 s, which a five-second window let arrive to nobody: the
  // consumer ended the session itself and the exit went on to retry and to
  // post the terminator at a dead call. The default window now covers it,
  // and the exit stops at the first sign of the end whoever sees it.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("one end, the report at 6.3 s inside the default window, no retry, no terminator, agent-hung-up", async () => {
    vi.useFakeTimers();
    const { deps: d, posts, recorded } = scripted([after(2_000, NOT_ACTIVE)]);
    const pending = hangUp(d);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts.map((post) => post.action)).toEqual(["end"]);
    await vi.advanceTimersByTimeAsync(4_300);
    expect(
      notifyProviderEndedCall("call-1", { kind: "end-of-call-report", reason: "assistant-said-end-call-phrase" }),
    ).toBe(true);
    const result = await pending;
    expect(result).toMatchObject({
      ended: true,
      providerEnd: "confirmed",
      providerReason: "assistant-said-end-call-phrase",
    });
    expect(posts.map((post) => post.action)).toEqual(["end"]);
    expect(recorded).toEqual([
      { outcome: TELEPHONY_OUTCOME_BY_REASON.hangup, providerReason: "assistant-said-end-call-phrase" },
    ]);
  });

  it("the report never arriving: the retry, the terminator, both windows, then the refusal", async () => {
    vi.useFakeTimers();
    const { deps: d, posts, recorded } = scripted([after(2_000, NOT_ACTIVE)]);
    const pending = hangUp(d);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts.map((post) => post.action)).toEqual(["end", "end", "say-and-end"]);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result).toMatchObject({ ended: true, providerEnd: "refused" });
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_REFUSED }]);
  });

  it("the report landing while the retry is in flight still concludes the exit, with no terminator", async () => {
    vi.useFakeTimers();
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE, after(2_000, NOT_ACTIVE)]);
    const pending = hangUp(d);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(posts.map((post) => post.action)).toEqual(["end", "end"]);
    // The consumer sees the end first, between the exit's steps.
    expect(notifyProviderEndedCall("call-1", { kind: "end-of-call-report" })).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;
    expect(result).toMatchObject({ ended: true, providerEnd: "confirmed" });
    expect(posts.map((post) => post.action)).toEqual(["end", "end"]);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.hangup }]);
  });

  it("stops as soon as the call is gone from the registry, whoever ended it", async () => {
    let answered = 0;
    const {
      deps: d,
      posts,
      recorded,
    } = scripted([NOT_ACTIVE], {
      live: undefined,
    });
    // The first post finds the call live; after the refused end it is gone.
    (d as unknown as { getVoiceSession: () => VoiceSessionRecord | undefined }).getVoiceSession = () =>
      answered++ === 0 ? session() : undefined;
    const result = await hangUp(d, 10);
    expect(result).toMatchObject({ ended: true, providerEnd: "confirmed" });
    expect(posts.map((post) => post.action)).toEqual(["end"]);
    expect(recorded).toEqual([{ outcome: TELEPHONY_OUTCOME_BY_REASON.hangup }]);
  });
});

describe("the outcome of a provider-ended call, from the words of its reason", () => {
  // mai, 13:33 on 2026-09-04: Vapi ended the call on silence-timed-out and the
  // card told the operator they had hung up, because every webhook exit read
  // as caller-hung-up. Vapi's reasons are the pinned examples; the match is on
  // words, so another provider's wording reads the same way.
  it.each([
    ["customer-ended-call", "caller-hung-up"],
    ["user hung up", "caller-hung-up"],
    ["caller_disconnected", "caller-hung-up"],
    ["assistant-said-end-call-phrase", "agent-hung-up"],
    ["assistant-ended-call", "agent-hung-up"],
    ["assistant-ended-call-after-message-spoken", "agent-hung-up"],
    ["silence-timed-out", "idle"],
    ["exceeded-max-duration", TELEPHONY_OUTCOME_TIME_LIMIT],
    ["max_duration_reached", TELEPHONY_OUTCOME_TIME_LIMIT],
    ["pipeline-error-openai-llm-failed", TELEPHONY_OUTCOME_PROVIDER_ENDED],
    ["customer-did-not-answer", TELEPHONY_OUTCOME_PROVIDER_ENDED],
    [undefined, TELEPHONY_OUTCOME_PROVIDER_ENDED],
  ])("reads %s as %s", (reason, outcome) => {
    expect(outcomeForProviderReason(reason)).toBe(outcome);
  });

  it("records the mapped outcome and the raw reason on the ended entry of a webhook exit", async () => {
    const { deps: d, recorded } = deps({ ok: true });
    await endTelephonyCall({ session: session(), reason: "webhook", providerReason: "silence-timed-out", deps: d });
    expect(recorded).toEqual([{ outcome: "idle", providerReason: "silence-timed-out" }]);
    const { deps: d2, recorded: recorded2 } = deps({ ok: true });
    await endTelephonyCall({
      session: session(),
      reason: "webhook",
      providerReason: "exceeded-max-duration",
      deps: d2,
    });
    expect(recorded2).toEqual([{ outcome: TELEPHONY_OUTCOME_TIME_LIMIT, providerReason: "exceeded-max-duration" }]);
    const { deps: d3, recorded: recorded3 } = deps({ ok: true });
    await endTelephonyCall({ session: session(), reason: "webhook", deps: d3 });
    expect(recorded3).toEqual([{ outcome: TELEPHONY_OUTCOME_PROVIDER_ENDED }]);
  });

  it("keeps the agent's hang-up as the outcome when the provider's event confirmed it, with the reason alongside", async () => {
    const { deps: d, posts, recorded } = scripted([NOT_ACTIVE]);
    const pending = hangUp(d, 500);
    await new Promise((resolve) => setTimeout(resolve, 10));
    notifyProviderEndedCall("call-1", { kind: "end-of-call-report", reason: "assistant-said-end-call-phrase" });
    await pending;
    expect(posts).toHaveLength(1);
    expect(recorded).toEqual([
      { outcome: TELEPHONY_OUTCOME_BY_REASON.hangup, providerReason: "assistant-said-end-call-phrase" },
    ]);
  });
});

describe("the call row agrees with the ended entry", () => {
  // Lane D, 2026-09-04: the Phone lines page read the row's outcome and said
  // "Ended by the provider" where the card said "Ended after a silence",
  // because the row had been given the exit's reason word.
  it("closes the row with the resolved outcome and the provider's reason on a webhook exit", async () => {
    const { deps: d, recorded } = deps({ ok: true });
    const endCallRecord = vi.fn(() => true);
    (d as unknown as { endCallRecord: typeof endCallRecord }).endCallRecord = endCallRecord;
    await endTelephonyCall({ session: session(), reason: "webhook", providerReason: "silence-timed-out", deps: d });
    expect(recorded).toEqual([{ outcome: "idle", providerReason: "silence-timed-out" }]);
    expect(endCallRecord).toHaveBeenCalledWith({ providerCallId: "call-1" }, "idle", undefined, "silence-timed-out");
  });
});
