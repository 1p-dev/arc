/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: vi.fn() },
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { TelephonyCallsContext, type TelephonyCallsContextValue } from "@/components/assistant-ui/thread/contexts";
import {
  HANG_UP_HELP_MESSAGE,
  HANG_UP_PENDING_MESSAGE,
  HANG_UP_UNAVAILABLE_MESSAGE,
  LIVE_CALL_HINT,
  LiveTelephoneCallBanner,
  PHONE_LINE_END_METHOD,
} from "@/components/chat/TelephoneCallCard";
import { ALL_PROJECTS_TONE_CLASS } from "@/lib/all-projects-tone";
import { publishTelephonyCalls, resetTelephonyCallStoreForTests } from "@/lib/telephony-call-store";
import { indexTelephonyCalls, type TelephonyCallIndex } from "@/lib/telephony-calls";
import type { RawChatMessage } from "@/lib/message-converter";

const SESSION_KEY = "agent:main:phone-1";
const T0 = Date.parse("2026-09-03T10:00:00.000Z");

const PHONE_START = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-1",
  mode: "live-voice",
  enabled: true,
  event: "call-started",
  transport: "telephony",
  callId: "call-1",
  lineId: "line-main",
  direction: "inbound",
  from: "+44 7700 900123",
  to: "+44 20 7946 0000",
  provider: "vapi",
};

const PHONE_END = { ...PHONE_START, enabled: false, event: "call-ended" };
/** The ended marker as written before transport landed: pairs to its start by call id only. */
const LEGACY_PHONE_END = (({ transport: _t, ...rest }) => rest)(PHONE_END);

const BROWSER_START = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-b",
  mode: "live-voice",
  enabled: true,
  event: "call-started",
  callId: "browser-1",
};

function raw(system: Record<string, unknown>, ts: number): RawChatMessage {
  return {
    role: "user",
    content: "",
    timestamp: ts,
    system: { type: "mode-change", severity: "info", data: system },
  };
}

function liveIndex(): TelephonyCallIndex {
  return indexTelephonyCalls([raw(PHONE_START, T0)]);
}

function endedIndex(outcome?: string): TelephonyCallIndex {
  return indexTelephonyCalls([raw(PHONE_START, T0), raw({ ...PHONE_END, ...(outcome ? { outcome } : {}) }, T0 + 272_000)]);
}

function renderStarted(index: TelephonyCallIndex, data: Record<string, unknown> = PHONE_START) {
  const value: TelephonyCallsContextValue = { sessionKey: SESSION_KEY, index };
  return render(
    <TelephonyCallsContext.Provider value={value}>
      <SystemNoticeCard
        system={{ type: "mode-change", severity: "info", data }}
        text="Telephone call started: replies on this session are now spoken aloud."
      />
    </TelephonyCallsContext.Provider>,
  );
}

function renderEnded(index: TelephonyCallIndex, data: Record<string, unknown> = PHONE_END) {
  const value: TelephonyCallsContextValue = { sessionKey: SESSION_KEY, index };
  return render(
    <TelephonyCallsContext.Provider value={value}>
      <SystemNoticeCard
        system={{ type: "mode-change", severity: "info", data }}
        text="Telephone call ended: replies are written text again. The channel-voice speech rules no longer apply."
      />
    </TelephonyCallsContext.Provider>,
  );
}

function renderBanner(index: TelephonyCallIndex = liveIndex(), sessionKey = SESSION_KEY) {
  publishTelephonyCalls(SESSION_KEY, index);
  return render(<LiveTelephoneCallBanner sessionKey={sessionKey} />);
}

beforeEach(() => {
  mocks.request.mockReset();
  mocks.toastError.mockReset();
  resetTelephonyCallStoreForTests();
});

afterEach(() => {
  cleanup();
  resetTelephonyCallStoreForTests();
  vi.useRealTimers();
});

describe("the telephone call started card", () => {
  it("is a plain transcript card in the ended card's family: direction, number, provider and line", () => {
    renderStarted(liveIndex());
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-telephone-call", "started");
    expect(card).toHaveAttribute("data-call-id", "call-1");
    expect(card).toHaveClass("border-l-2", "border-l-border", "bg-card", "rounded-lg");
    expect(card).toHaveTextContent("Telephone call started · Inbound call from +44 7700 900123 · via vapi · line line-main");
    expect(card.querySelector("svg")).toHaveClass("lucide-phone-incoming", "text-muted-foreground");
    // The model-facing entry text and its instruction block never show.
    expect(card).not.toHaveTextContent("spoken aloud");
  });

  it("carries no live state: no timer, no button, whether the call is live or over", () => {
    for (const index of [liveIndex(), endedIndex(), { calls: new Map(), live: null } as TelephonyCallIndex]) {
      const { unmount } = renderStarted(index);
      expect(document.querySelector("[data-live-call-timer]")).toBeNull();
      expect(document.querySelector("[data-hang-up]")).toBeNull();
      expect(screen.getByRole("status")).not.toHaveAttribute("data-live");
      unmount();
    }
  });

  it("names the callee on an outbound call", () => {
    renderStarted(indexTelephonyCalls([raw({ ...PHONE_START, direction: "outbound" }, T0)]), {
      ...PHONE_START,
      direction: "outbound",
    });
    expect(screen.getByRole("status")).toHaveTextContent("Outbound call to +44 20 7946 0000");
    expect(screen.getByRole("status").querySelector("svg")).toHaveClass("lucide-phone-outgoing");
  });
});

describe("the live telephone call banner", () => {
  it("keeps a quiet, empty status region that takes no flow space while no call is live", () => {
    render(<LiveTelephoneCallBanner sessionKey={SESSION_KEY} />);
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveAttribute("data-live-call-banner", "false");
    expect(region).toBeEmptyDOMElement();
    expect(region).toHaveClass("sr-only");
  });

  it("shows the call's facts, the hint as its subtitle and Hang up, in the All projects red, while live", () => {
    renderBanner();
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("data-live-call-banner", "true");
    expect(region).not.toHaveClass("sr-only");
    const banner = region.querySelector("[data-call-id=\"call-1\"]");
    for (const cls of ALL_PROJECTS_TONE_CLASS.split(" ")) expect(banner).toHaveClass(cls);
    expect(region).toHaveTextContent("Inbound call from +44 7700 900123, telephone call in progress");
    expect(region).toHaveTextContent("via vapi");
    expect(region).toHaveTextContent("line line-main");
    expect(region).toHaveTextContent(LIVE_CALL_HINT);
    expect(banner?.querySelector("svg")).toHaveClass("lucide-phone-incoming");
    const button = screen.getByRole("button", { name: "Hang up" });
    expect(button).toBeEnabled();
    // The family's inverse on a solid red ground: white pill, the red as text.
    expect(button).toHaveClass("bg-white", "text-red-700", "disabled:opacity-60");
  });

  it("ticks a timer once a second that assistive technology does not hear", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 65_000);
    renderBanner();
    const timer = document.querySelector("[data-live-call-timer]");
    expect(timer).toHaveAttribute("aria-hidden", "true");
    expect(timer).toHaveTextContent("1:05");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(timer).toHaveTextContent("1:06");
    // The status sentence carries no digits, so the tick announces nothing.
    expect(screen.getByRole("status").textContent?.replace(timer?.textContent ?? "", "")).not.toMatch(/\d:\d\d/);
  });

  it("empties once the call has ended, and ignores a live call on another chat", () => {
    renderBanner();
    act(() => publishTelephonyCalls(SESSION_KEY, endedIndex()));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    act(() => publishTelephonyCalls("agent:main:other", liveIndex()));
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});

describe("the hang-up button", () => {
  it("calls phoneLine.end with the chat's session key and is down with its reason while waiting", async () => {
    let resolve!: (value: { ok: boolean }) => void;
    mocks.request.mockImplementation(() => new Promise((r) => { resolve = r; }));
    renderBanner();
    const button = screen.getByRole("button", { name: "Hang up" });
    expect(button).toHaveAccessibleDescription(HANG_UP_HELP_MESSAGE);

    fireEvent.click(button);
    expect(mocks.request).toHaveBeenCalledWith(PHONE_LINE_END_METHOD, { sessionKey: SESSION_KEY });
    await waitFor(() => expect(button).toBeDisabled());
    expect(button).toHaveAccessibleDescription(HANG_UP_PENDING_MESSAGE);

    await act(async () => {
      resolve({ ok: true });
    });
    await waitFor(() => expect(button).toBeEnabled());
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("stays down with a reason, and does not crash, when the runtime has no such method", async () => {
    mocks.request.mockResolvedValue({
      ok: false,
      error: { code: "INVALID_REQUEST", message: `unknown method: ${PHONE_LINE_END_METHOD}` },
    });
    renderBanner();
    const button = screen.getByRole("button", { name: "Hang up" });
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAccessibleDescription(HANG_UP_UNAVAILABLE_MESSAGE));
    expect(button).toBeDisabled();
    expect(mocks.toastError).toHaveBeenCalledWith(HANG_UP_UNAVAILABLE_MESSAGE);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });

  it("reports any other refusal in the runtime's words and lets the operator try again", async () => {
    mocks.request.mockResolvedValue({
      ok: false,
      error: { code: "phone_line_no_live_call", message: "No live telephone call on this chat." },
    });
    renderBanner();
    const button = screen.getByRole("button", { name: "Hang up" });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("No live telephone call on this chat."));
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("survives a rejected request, such as a runtime that is not connected", async () => {
    mocks.request.mockRejectedValue(new Error("Not connected"));
    renderBanner();
    const button = screen.getByRole("button", { name: "Hang up" });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Not connected"));
    await waitFor(() => expect(button).toBeEnabled());
  });
});

describe("the telephone call ended card", () => {
  it("shows the duration from the started entry and the outcome when present", () => {
    renderEnded(endedIndex("caller-hung-up"));
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-telephone-call", "ended");
    expect(card).toHaveTextContent("Telephone call ended · 4:32 · The caller hung up");
    expect(card.querySelector("[data-call-duration]")).toHaveTextContent("4:32");
  });

  it("never reads as a clean end when the provider refused to hang up", () => {
    renderEnded(endedIndex("provider-refused-hangup"), { ...PHONE_END, outcome: "provider-refused-hangup" });
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Telephone call ended · 4:32 · Ended here; the provider refused to hang up");
  });

  it("says just ended when the entry carries no outcome", () => {
    renderEnded(endedIndex());
    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Telephone call ended · 4:32");
    expect(card).not.toHaveTextContent("hung up");
  });

  it("renders the ended card without a duration when only the ended entry is loaded", () => {
    renderEnded(indexTelephonyCalls([raw({ ...PHONE_END, outcome: "unanswered" }, T0)]), {
      ...PHONE_END,
      outcome: "unanswered",
    });
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-telephone-call", "ended");
    expect(card).toHaveTextContent("Telephone call ended · Not answered");
    expect(card.querySelector("[data-call-duration]")).toBeNull();
  });

  it("falls back to the plain mode card for an ended marker without transport whose start is not loaded", () => {
    renderEnded({ calls: new Map(), live: null }, LEGACY_PHONE_END);
    const card = screen.getByRole("status");
    expect(card).not.toHaveAttribute("data-telephone-call");
    expect(card).toHaveAttribute("data-conversation-mode", "live-voice");
    expect(card).toHaveAttribute("data-enabled", "false");
    expect(card).toHaveTextContent("Telephone call ended: replies are written text again.");
  });
});

describe("browser calls render exactly as before", () => {
  it("keeps the started marker's card, accent, icon and text, with no telephone parts", () => {
    renderStarted(liveIndex(), BROWSER_START);
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-conversation-mode", "live-voice");
    expect(card).toHaveAttribute("data-enabled", "true");
    expect(card).toHaveClass("my-2", "flex", "items-center", "gap-2.5", "rounded-lg", "border", "border-border", "bg-card");
    expect(card).toHaveClass("border-l-4", "border-l-brand-icon");
    expect(card.querySelectorAll("svg")).toHaveLength(1);
    expect(card.querySelector("svg")).toHaveClass("text-brand-icon");
    expect(card).toHaveTextContent("Telephone call started: replies on this session are now spoken aloud.");
    expect(card).not.toHaveAttribute("data-telephone-call");
    expect(document.querySelector("[data-hang-up]")).toBeNull();
    expect(document.querySelector("[data-live-call-timer]")).toBeNull();
  });

  it("keeps the ended marker's muted card even when a telephone call is indexed on the same chat", () => {
    renderEnded(endedIndex(), { ...BROWSER_START, enabled: false, event: "call-ended" });
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-conversation-mode", "live-voice");
    expect(card).toHaveAttribute("data-enabled", "false");
    expect(card).toHaveClass("border-l-2", "border-l-border");
    expect(card.querySelector("svg")).toHaveClass("text-muted-foreground");
    expect(card).not.toHaveAttribute("data-telephone-call");
  });
});

describe("the provider's own ends on the card", () => {
  it("says the time limit, and the provider's reason when it ended the call for its own", () => {
    const timeLimit = { ...PHONE_END, outcome: "time-limit" };
    renderEnded(indexTelephonyCalls([raw(PHONE_START, T0), raw(timeLimit, T0 + 272_000)]), timeLimit);
    expect(screen.getByRole("status")).toHaveTextContent("Ended at the time limit");
    cleanup();
    const providerEnded = { ...PHONE_END, outcome: "provider-ended", reason: "silence-timed-out" };
    renderEnded(indexTelephonyCalls([raw(PHONE_START, T0), raw(providerEnded, T0 + 272_000)]), providerEnded);
    expect(screen.getByRole("status")).toHaveTextContent("Ended by the provider (silence-timed-out)");
  });
});
