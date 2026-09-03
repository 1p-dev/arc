/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearTelephonyCalls,
  getLiveTelephoneCallKeys,
  getTelephonyCallIndex,
  publishTelephonyCalls,
  resetTelephonyCallStoreForTests,
  useLiveTelephoneCall,
  useLiveTelephoneCallKeys,
  useTelephonyCallIndex,
} from "@/lib/telephony-call-store";
import { EMPTY_TELEPHONY_CALL_INDEX, type TelephonyCallIndex, type TelephonyCallRecord } from "@/lib/telephony-calls";

const LIVE: TelephonyCallRecord = {
  callId: "call-1",
  direction: "inbound",
  provider: "vapi",
  from: "+44 7700 900123",
  startedAt: 1_000,
  ended: false,
};

function indexOf(...records: TelephonyCallRecord[]): TelephonyCallIndex {
  const calls = new Map(records.map((r) => [r.callId, r]));
  let live: TelephonyCallRecord | null = null;
  for (const r of calls.values()) if (!r.ended) live = r;
  return { calls, live };
}

function Probe({ sessionKey }: { sessionKey: string }) {
  const live = useLiveTelephoneCall(sessionKey);
  const index = useTelephonyCallIndex(sessionKey);
  const keys = useLiveTelephoneCallKeys();
  return (
    <>
      <output aria-label="live">{live ? live.callId : "none"}</output>
      <output aria-label="calls">{index.calls.size}</output>
      <output aria-label="keys">{[...keys].sort().join(",") || "none"}</output>
    </>
  );
}

beforeEach(() => resetTelephonyCallStoreForTests());
// Unmount the probes before the reset notifies, so no subscriber updates outside act.
afterEach(() => {
  cleanup();
  resetTelephonyCallStoreForTests();
});

describe("telephony call store", () => {
  it("answers empty for a chat nobody has published", () => {
    expect(getTelephonyCallIndex("agent:main:x")).toBe(EMPTY_TELEPHONY_CALL_INDEX);
    expect(getLiveTelephoneCallKeys().size).toBe(0);
  });

  it("re-renders subscribers when their chat's calls change, keyed case-insensitively", () => {
    render(<Probe sessionKey="Agent:Main:Chat-1" />);
    expect(screen.getByLabelText("live")).toHaveTextContent("none");

    act(() => publishTelephonyCalls("agent:main:chat-1", indexOf(LIVE)));
    expect(screen.getByLabelText("live")).toHaveTextContent("call-1");
    expect(screen.getByLabelText("calls")).toHaveTextContent("1");
    expect(screen.getByLabelText("keys")).toHaveTextContent("agent:main:chat-1");

    act(() => publishTelephonyCalls("agent:main:chat-1", indexOf({ ...LIVE, ended: true, endedAt: 5_000 })));
    expect(screen.getByLabelText("live")).toHaveTextContent("none");
    expect(screen.getByLabelText("calls")).toHaveTextContent("1");
    expect(screen.getByLabelText("keys")).toHaveTextContent("none");
  });

  it("lists every chat with a live call and forgets a chat that is cleared", () => {
    publishTelephonyCalls("agent:main:a", indexOf(LIVE));
    publishTelephonyCalls("agent:main:b", indexOf({ ...LIVE, callId: "call-2" }));
    publishTelephonyCalls("agent:main:c", indexOf({ ...LIVE, callId: "call-3", ended: true }));
    expect([...getLiveTelephoneCallKeys()].sort()).toEqual(["agent:main:a", "agent:main:b"]);

    clearTelephonyCalls("agent:main:a");
    expect([...getLiveTelephoneCallKeys()]).toEqual(["agent:main:b"]);
    expect(getTelephonyCallIndex("agent:main:a")).toBe(EMPTY_TELEPHONY_CALL_INDEX);
  });

  it("treats an empty index as forgetting the chat, and ignores a blank key", () => {
    publishTelephonyCalls("agent:main:a", indexOf(LIVE));
    publishTelephonyCalls("agent:main:a", EMPTY_TELEPHONY_CALL_INDEX);
    expect(getTelephonyCallIndex("agent:main:a")).toBe(EMPTY_TELEPHONY_CALL_INDEX);
    publishTelephonyCalls("   ", indexOf(LIVE));
    expect(getLiveTelephoneCallKeys().size).toBe(0);
  });
});
