import { describe, expect, it } from "vitest";
import { chatPathForSessionKey, parseChatRoute } from "@/lib/chat-routes";
import {
  buildPhoneLineUpdate,
  describePhoneCall,
  describePhoneCallOutcome,
  draftFromPhoneLine,
  formatPhoneCallDuration,
  formatPhoneCallTime,
  parseBindingLines,
  parseControlRecipeText,
  parseNumberLines,
  readPhoneCallsPage,
  readPhoneLines,
  readPhoneLineTestResult,
  type PhoneLineSummary,
} from "@/lib/phone-lines";

const LINE: PhoneLineSummary = {
  lineId: "line_aaaaaaaaaaaa",
  agentId: "main",
  name: "Front desk",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: [],
  keyPrefix: "ek_abcdefghi…",
  status: "ready",
  controlActions: ["say"],
  control: { url: "{{controlUrl}}", actions: { say: { type: "say" } } },
  callerChats: "per-caller",
  bindings: [{ number: "+442079460123", chat: "main" }],
};

describe("chatPathForSessionKey", () => {
  it("builds the path parseChatRoute reads back, encoding each segment", () => {
    const key = "agent:main:telephony:line_1:direct:+442079460123";
    const path = chatPathForSessionKey(key);
    expect(path).toBe("/chat/agent/main/telephony/line_1/direct/%2B442079460123");
    expect(parseChatRoute(path)).toEqual({ kind: "session", sessionKey: key });
    expect(chatPathForSessionKey("agent:main:main")).toBe("/chat/agent/main/main");
  });
});

describe("the wire readers", () => {
  it("reads lines defensively: a payload with no list is none, a malformed row is dropped, defaults fill in", () => {
    expect(readPhoneLines({ channelOrder: [] })).toEqual([]);
    expect(readPhoneLines(undefined)).toEqual([]);
    const lines = readPhoneLines({
      lines: [
        { lineId: "line_1", agentId: "main", provider: "vapi" },
        { nope: true },
        { lineId: "line_2", status: "re-register", callerChats: "per-call", bindings: [{ number: "+1", chat: "main" }, {}] },
      ],
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      lineId: "line_1",
      mode: "brain",
      numbers: [],
      status: "ready",
      callerChats: "per-caller",
      bindings: [],
    });
    expect(lines[1]).toMatchObject({ status: "re-register", callerChats: "per-call", bindings: [{ number: "+1", chat: "main" }] });
  });

  it("reads a calls page: rows missing their chat or start are dropped, and the cursor rides along", () => {
    const page = readPhoneCallsPage({
      calls: [
        { id: "a", lineId: "l", sessionKey: "agent:main:main", startedAt: 5, live: true, providerReason: "customer-ended-call" },
        { id: "b", lineId: "l", startedAt: 5 },
        { id: "c", lineId: "l", sessionKey: "agent:main:main", startedAt: "5" },
      ],
      nextCursor: "abc",
    });
    expect(page.calls.map((call) => call.id)).toEqual(["a"]);
    expect(page.calls[0]).toMatchObject({ direction: "inbound", live: true, providerReason: "customer-ended-call" });
    expect(page.nextCursor).toBe("abc");
    expect(readPhoneCallsPage({ channels: {} })).toEqual({ calls: [] });
  });

  it("reads a test result", () => {
    expect(readPhoneLineTestResult({ ok: true, checks: [{ check: "x", ok: true, detail: "d" }, 4], note: "n" })).toEqual({
      ok: true,
      checks: [{ check: "x", ok: true, detail: "d" }],
      note: "n",
    });
    expect(readPhoneLineTestResult(null)).toEqual({ ok: false, checks: [] });
  });
});

describe("the call's words", () => {
  const now = new Date(2026, 8, 4, 14, 30, 0);

  it("names the day the way a person would, with the clock in 24 hours", () => {
    expect(formatPhoneCallTime(new Date(2026, 8, 4, 9, 5).getTime(), now)).toBe("Today 09:05");
    expect(formatPhoneCallTime(new Date(2026, 8, 3, 23, 59).getTime(), now)).toBe("Yesterday 23:59");
    expect(formatPhoneCallTime(new Date(2026, 7, 30, 14, 30).getTime(), now)).toBe("30 Aug 14:30");
    expect(formatPhoneCallTime(new Date(2025, 11, 24, 18, 0).getTime(), now)).toBe("24 Dec 2025 18:00");
    expect(formatPhoneCallTime(Number.NaN, now)).toBe("");
  });

  it("describes the call from the remote party", () => {
    expect(describePhoneCall({ direction: "inbound", from: "+1", to: "+2" })).toBe("Inbound from +1");
    expect(describePhoneCall({ direction: "outbound", from: "+1", to: "+2" })).toBe("Outbound to +2");
    expect(describePhoneCall({ direction: "inbound" })).toBe("Inbound from an unknown number");
  });

  it("uses the ended card's outcome sentences, and says what an open row honestly can", () => {
    expect(describePhoneCallOutcome({ live: true })).toBe("In progress");
    expect(describePhoneCallOutcome({ live: false, endedAt: 1, outcome: "operator-hung-up" })).toBe("You hung up");
    expect(describePhoneCallOutcome({ live: false, endedAt: 1, outcome: "provider-ended" })).toBe("Ended by the provider");
    expect(
      describePhoneCallOutcome({ live: false, endedAt: 1, outcome: "provider-ended", providerReason: "silence-timed-out" }),
    ).toBe("Ended by the provider (silence-timed-out)");
    expect(describePhoneCallOutcome({ live: false, endedAt: 1, outcome: "stale-at-boot" })).toBe(
      "Ended when the runtime restarted",
    );
    expect(describePhoneCallOutcome({ live: false, endedAt: 1 })).toBe("Ended");
    expect(describePhoneCallOutcome({ live: false })).toBe("Not ended yet");
  });

  it("gives a live call a ticking length, an ended one its recorded length, and an abandoned row none", () => {
    expect(formatPhoneCallDuration({ live: true, startedAt: 1_000 }, 96_000)).toBe("1:35");
    expect(formatPhoneCallDuration({ live: false, startedAt: 1_000, durationMs: 272_000 }, 999_999)).toBe("4:32");
    expect(formatPhoneCallDuration({ live: false, startedAt: 1_000 }, 999_999)).toBe("—");
  });
});

describe("the editor's parsing", () => {
  it("takes numbers one per line or comma-separated", () => {
    expect(parseNumberLines("+1\n+2, +3 ,\n\n")).toEqual(["+1", "+2", "+3"]);
    expect(parseNumberLines("")).toEqual([]);
  });

  it("reads number rules and names the line it cannot read", () => {
    expect(parseBindingLines("+1 main\n\n+2 per-call\n+3 agent:main:x")).toEqual({
      bindings: [
        { number: "+1", chat: "main" },
        { number: "+2", chat: "per-call" },
        { number: "+3", chat: "agent:main:x" },
      ],
    });
    expect(parseBindingLines("+1 main\n+2").error).toContain("Line 2");
    expect(parseBindingLines("+1 main extra").error).toContain("Line 1");
  });

  it("reads the recipe as one JSON object, empty meaning none", () => {
    expect(parseControlRecipeText(" ")).toEqual({ control: null });
    expect(parseControlRecipeText('{"url":"x"}')).toEqual({ control: { url: "x" } });
    expect(parseControlRecipeText("nope").error).toBe("The control recipe must be valid JSON.");
    expect(parseControlRecipeText("[]").error).toContain("JSON object");
  });

  it("sends nothing for an unchanged draft, and only the changed fields otherwise", () => {
    const draft = draftFromPhoneLine(LINE);
    expect(buildPhoneLineUpdate(LINE, draft)).toEqual({ patch: {}, errors: {} });

    const changed = buildPhoneLineUpdate(LINE, {
      ...draft,
      name: "",
      operatorNumbers: "+447700900000",
      bindings: "",
      flushToken: "<flush />",
      control: "",
      callerChats: "per-call",
    });
    expect(changed.errors).toEqual({});
    expect(changed.patch).toEqual({
      name: null,
      callerChats: "per-call",
      operatorNumbers: ["+447700900000"],
      bindings: [],
      flushToken: "<flush />",
      control: null,
    });

    // A recipe typed differently but meaning the same is not a change.
    const sameRecipe = buildPhoneLineUpdate(LINE, { ...draft, control: JSON.stringify(LINE.control) });
    expect(sameRecipe.patch).toEqual({});

    const broken = buildPhoneLineUpdate(LINE, { ...draft, control: "{", bindings: "+1" });
    expect(Object.keys(broken.errors).sort()).toEqual(["bindings", "control"]);
  });
});
