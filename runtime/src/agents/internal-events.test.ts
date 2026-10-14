/**
 * The runtime-context block the model reads, and the marker that opens it.
 *
 * The operator's finding of 2026-09-03 was a main agent introducing itself as
 * "connected to Claude, through Player One". The block below is prepended to the
 * parent's own turn, so its opening line is one of the few places in a session
 * where the model is told a platform name at all. It now says Player One.
 *
 * The pair, not the flip, is what these cases hold: the Player One spelling is the
 * one emitted, and BOTH spellings are still recognised, because a transcript
 * already on disk carries whatever the build of the day emitted and a peer on
 * an older build still emits the old one. A reader taught only the new name
 * would prepend a second block onto a body that already has one.
 */
import { describe, expect, it } from "vitest";
import {
  INTERNAL_CONTEXT_MARKER,
  LEGACY_INTERNAL_CONTEXT_MARKERS,
  hasInternalContextMarker,
} from "../canon/internal-context-marker.js";
import {
  type AgentInternalEvent,
  formatAgentInternalEventsForPrompt,
  prependAgentInternalEventContext,
} from "./internal-events.js";

const EVENT: AgentInternalEvent = {
  type: "task_completion",
  source: "subagent",
  childSessionKey: "agent:main:subagent:child-1",
  childSessionId: "child-session-123",
  announceType: "subagent task",
  taskLabel: "do thing",
  status: "ok",
  statusLabel: "completed",
  result: "raw subagent reply",
  replyInstruction: "Convert the result above into your normal assistant voice.",
};

describe("the runtime-context block the model reads", () => {
  it("opens with the neutral marker and names no product", () => {
    const rendered = formatAgentInternalEventsForPrompt([EVENT]);

    expect(rendered.split("\n")[0]).toBe("Runtime context (internal):");
    expect(rendered.split("\n")[0]).toBe(INTERNAL_CONTEXT_MARKER);
    expect(rendered.toLowerCase()).not.toContain("openclaw");
    expect(rendered.toLowerCase()).not.toContain("easy");
    expect(rendered.toLowerCase()).not.toContain("player one");
    // The control: the rest of the block is unchanged, so the pin above is
    // reading a real render and not an empty string.
    expect(rendered).toContain("[Internal task completion event]");
    expect(rendered).toContain("<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>");
    expect(rendered).toContain("raw subagent reply");
  });

  it("renders nothing at all when there are no events", () => {
    expect(formatAgentInternalEventsForPrompt([])).toBe("");
    expect(formatAgentInternalEventsForPrompt(undefined)).toBe("");
  });
});

describe("the marker readers accept the emitted and the legacy spellings", () => {
  it("recognises the emitted marker and every legacy one", () => {
    expect(hasInternalContextMarker(`${INTERNAL_CONTEXT_MARKER}\nbody`)).toBe(true);
    for (const legacy of LEGACY_INTERNAL_CONTEXT_MARKERS) {
      expect(`${legacy}: ${hasInternalContextMarker(`${legacy}\nbody`)}`).toBe(`${legacy}: true`);
    }
    // The control: an ordinary turn is not mistaken for a runtime block.
    expect(hasInternalContextMarker("Player One runtime context")).toBe(false);
    expect(hasInternalContextMarker("Please summarise the Player One docs")).toBe(false);
  });

  it("names the legacy spellings the transcripts actually carry", () => {
    // Spelled out once, so a well-meaning tidy of the canon list fails here
    // rather than silently orphaning every stored transcript before the legacy
    // conversion has rewritten them.
    expect([...LEGACY_INTERNAL_CONTEXT_MARKERS]).toEqual([
      "Player One runtime context (internal):",
      "Player One runtime context (internal):",
    ]);
  });
});

describe("prepending the block to a turn", () => {
  it("prepends the block to a plain turn", () => {
    const out = prependAgentInternalEventContext("Hello", [EVENT]);

    expect(out.startsWith(`${INTERNAL_CONTEXT_MARKER}\n`)).toBe(true);
    expect(out.endsWith("\n\nHello")).toBe(true);
  });

  it("leaves a turn that already carries a block alone, under ANY spelling", () => {
    for (const marker of [INTERNAL_CONTEXT_MARKER, ...LEGACY_INTERNAL_CONTEXT_MARKERS]) {
      const already = `${marker}\nsomething the last build wrote\n\nHello`;
      expect(`${marker}: ${prependAgentInternalEventContext(already, [EVENT])}`).toBe(`${marker}: ${already}`);
    }
  });

  it("returns the body untouched when there is nothing to prepend", () => {
    expect(prependAgentInternalEventContext("Hello", [])).toBe("Hello");
    expect(prependAgentInternalEventContext("Hello", undefined)).toBe("Hello");
  });
});
