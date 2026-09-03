/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { CompactLayoutContext, TelephonyCallsContext } from "@/components/assistant-ui/thread/contexts";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import {
  VOICE_PANEL_FRAME_CLASSES,
  VOICE_PANEL_ICON_CLASSES,
  VOICE_PANEL_LABEL_CLASSES,
  VOICE_PANEL_TEXT_CLASSES,
} from "@/components/chat/VoicePanel";
import type { TelephonyCallIndex, TelephonyCallRecord } from "@/lib/telephony-calls";

function renderCaller(data: Record<string, unknown>, text: string, squeezed = false) {
  return render(
    <CompactLayoutContext.Provider value={squeezed}>
      <SystemNoticeCard system={{ type: "caller", severity: "info", data }} text={text} />
    </CompactLayoutContext.Provider>,
  );
}

const PHONE_CALL: TelephonyCallRecord = { callId: "call-1", direction: "inbound", provider: "vapi", ended: false };
const PHONE_INDEX: TelephonyCallIndex = { calls: new Map([[PHONE_CALL.callId, PHONE_CALL]]), live: PHONE_CALL };

const callerPanel = () => document.querySelector("[data-voice-panel=\"caller\"]");
const glyphs = () => Array.from(document.querySelectorAll("[data-caller-glyph]"));
const classesOf = (el: Element | null) => new Set(el?.className.split(/\s+/) ?? []);

describe("the caller entry bubble", () => {
  it("labels the words Caller with the phone glyph and the number, the way the model is told", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello, is that the clinic?");
    const panel = callerPanel();
    expect(panel).not.toBeNull();
    expect(panel).toHaveTextContent("Caller +44 7700 900123");
    expect(screen.getByText("Hello, is that the clinic?")).toBeInTheDocument();
    expect(panel?.querySelector("svg")).toHaveClass("lucide-phone");
    expect(panel?.querySelector("svg")?.closest("[aria-hidden=\"true\"]")).not.toBeNull();
    // The panel carries the identity, so there is no separate name row.
    expect(document.querySelector("[data-caller-label]")).toBeNull();
    expect(screen.getAllByText(/Caller/)).toHaveLength(1);
  });

  it("reads Caller unknown number when the number was withheld", () => {
    renderCaller({ callId: "call-1" }, "Hello?");
    expect(callerPanel()).toHaveTextContent("Caller unknown number");
  });

  it("is the spoken panel's construction in the other party's colour", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    render(
      <TelephonyCallsContext.Provider value={{ sessionKey: "agent:main:phone-1", index: PHONE_INDEX }}>
        <SmartText text="[[e:say]]Yes, of course.[[/e:say]]" />
      </TelephonyCallsContext.Provider>,
    );
    const caller = callerPanel();
    const spoken = document.querySelector("[data-voice-panel=\"spoken\"]");
    expect(spoken).not.toBeNull();
    for (const cls of VOICE_PANEL_FRAME_CLASSES.split(" ")) {
      expect(classesOf(caller)).toContain(cls);
      expect(classesOf(spoken)).toContain(cls);
    }
    const iconOf = (panel: Element | null) => panel?.querySelector("span[aria-hidden]");
    const labelOf = (panel: Element | null) => panel?.querySelector("span:not([aria-hidden])");
    const textOf = (panel: Element | null) => panel?.querySelector("p");
    for (const cls of VOICE_PANEL_ICON_CLASSES.split(" ")) {
      expect(classesOf(iconOf(caller) ?? null)).toContain(cls);
      expect(classesOf(iconOf(spoken) ?? null)).toContain(cls);
    }
    for (const cls of VOICE_PANEL_LABEL_CLASSES.split(" ")) {
      expect(classesOf(labelOf(caller) ?? null)).toContain(cls);
      expect(classesOf(labelOf(spoken) ?? null)).toContain(cls);
    }
    expect(textOf(caller)?.className).toBe(VOICE_PANEL_TEXT_CLASSES);
    expect(textOf(spoken)?.className).toBe(VOICE_PANEL_TEXT_CLASSES);
    // Same width behaviour: neither panel caps its own width.
    expect(caller?.className).not.toMatch(/max-w/);
    expect(spoken?.className).not.toMatch(/max-w/);
    // Different colour: the palette's orange accent, never the agent's indigo.
    expect(caller).toHaveClass("border-[hsl(var(--accent-orange)/0.6)]", "bg-[hsl(var(--accent-orange)/0.07)]");
    expect(caller).not.toHaveClass("border-brand-icon/50", "bg-brand-icon/5");
    expect(spoken).toHaveClass("border-brand-icon/50", "bg-brand-icon/5");
    expect(iconOf(caller)).toHaveClass("text-[hsl(var(--accent-orange))]");
    expect(spoken?.querySelector("svg")).toHaveClass("lucide-audio-lines");
  });

  it("keeps the phone glyph in the agent avatar's slot, at the agent avatar's size", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    const row = document.querySelector("[data-caller-entry]");
    expect(row).toHaveClass("flex", "items-start", "gap-3");
    expect(glyphs()).toHaveLength(1);
    const [desktop] = glyphs();
    expect(desktop).toHaveClass("h-8", "w-8", "rounded-full", "ring-2", "ring-card", "shadow-sm");
    expect(desktop).toHaveClass("hidden", "md:flex", "-ml-11");
    expect(desktop).toHaveClass("text-[hsl(var(--accent-orange))]");
  });

  it("drops the glyph in the squeezed side-chat, like the assistant, and keeps the panel", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?", true);
    expect(glyphs()).toHaveLength(0);
    expect(callerPanel()).toHaveTextContent("Caller +44 7700 900123");
  });

  it("is neither the operator's card bubble nor a system notice strip", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    expect(callerPanel()).not.toHaveClass("bg-card");
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-caller-entry] img")).toBeNull();
    expect(document.querySelector("[data-caller-entry] button")).toBeNull();
  });

  it("renders nothing for a caller entry without its call id or without words", () => {
    const { container: noCall } = renderCaller({ from: "+44 7700 900123" }, "Hello?");
    expect(noCall).toBeEmptyDOMElement();
    const { container: noWords } = renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "   ");
    expect(noWords).toBeEmptyDOMElement();
  });
});
