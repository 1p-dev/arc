/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TelephonyCallsContext } from "@/components/assistant-ui/thread/contexts";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import type { TelephonyCallIndex, TelephonyCallRecord } from "@/lib/telephony-calls";

const PHONE_CALL: TelephonyCallRecord = { callId: "call-1", direction: "inbound", provider: "vapi", ended: false };
const PHONE_INDEX: TelephonyCallIndex = { calls: new Map([[PHONE_CALL.callId, PHONE_CALL]]), live: PHONE_CALL };
const REPLY = "[[e:say]]Yes, we can move it to Tuesday.[[/e:say]]\n\nI checked the diary; Tuesday at ten is free.";

describe("voice say-block display", () => {
  it("hides speech control tags while preserving the spoken words", () => {
    render(
      <SmartText text="[[e:say]][speed: 1.1] [whispers] We are ready [short pause], go ahead.[[/e:say]]" />,
    );

    expect(screen.getByText("We are ready, go ahead.")).toBeInTheDocument();
    expect(screen.queryByText(/speed|whispers|short pause/i)).not.toBeInTheDocument();
  });

  it("does not render an empty say box for control-only content", () => {
    const { container } = render(
      <SmartText text="[[e:say]][speed 1.1] [long pause][[/e:say]]" />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("renders a browser call's reply exactly as before: a plain voice quote and plain text", () => {
    render(<SmartText text={REPLY} />);
    expect(screen.getByText("Yes, we can move it to Tuesday.")).toBeInTheDocument();
    expect(screen.getByText("I checked the diary; Tuesday at ten is free.")).toBeInTheDocument();
    expect(document.querySelector("[data-voice-quote]")).toBeNull();
    expect(document.querySelector("[data-chat-only]")).toBeNull();
    expect(screen.queryByText("Spoken")).toBeNull();
    expect(screen.queryByText("To you, not spoken")).toBeNull();
  });

  it("marks spoken against chat-only text on a chat that carries a telephone call", () => {
    render(
      <TelephonyCallsContext.Provider value={{ sessionKey: "agent:main:phone-1", index: PHONE_INDEX }}>
        <SmartText text={REPLY} />
      </TelephonyCallsContext.Provider>,
    );
    const spoken = document.querySelector("[data-voice-quote=\"spoken\"]");
    expect(spoken).not.toBeNull();
    expect(spoken).toHaveTextContent("Spoken");
    expect(spoken).toHaveTextContent("Yes, we can move it to Tuesday.");
    const chatOnly = document.querySelector("[data-chat-only]");
    expect(chatOnly).not.toBeNull();
    expect(chatOnly).toHaveTextContent("To you, not spoken");
    expect(chatOnly).toHaveTextContent("I checked the diary; Tuesday at ten is free.");
    // A reply with no say block is ordinary text even on that chat: nothing was spoken.
  });

  it("leaves a reply without a say block unmarked even on a telephone chat", () => {
    render(
      <TelephonyCallsContext.Provider value={{ sessionKey: "agent:main:phone-1", index: PHONE_INDEX }}>
        <SmartText text="Just a note for you." />
      </TelephonyCallsContext.Provider>,
    );
    expect(document.querySelector("[data-chat-only]")).toBeNull();
    expect(screen.getByText("Just a note for you.")).toBeInTheDocument();
  });
});
