/**
 * The runtime-context block the model reads, and the marker that opens it.
 *
 * The block is prepended to the parent's own turn, so its opening line is one
 * of the few places in a session where the model would be told a platform
 * name. The marker names none.
 */
import { describe, expect, it } from "vitest";
import { INTERNAL_CONTEXT_MARKER, hasInternalContextMarker } from "../canon/internal-context-marker.js";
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

describe("the marker reader", () => {
  it("recognises the emitted marker", () => {
    expect(hasInternalContextMarker(`${INTERNAL_CONTEXT_MARKER}\nbody`)).toBe(true);
    // The control: an ordinary turn is not mistaken for a runtime block.
    expect(hasInternalContextMarker("Player One runtime context")).toBe(false);
    expect(hasInternalContextMarker("Please summarise the Player One docs")).toBe(false);
  });
});

describe("prepending the block to a turn", () => {
  it("prepends the block to a plain turn", () => {
    const out = prependAgentInternalEventContext("Hello", [EVENT]);

    expect(out.startsWith(`${INTERNAL_CONTEXT_MARKER}\n`)).toBe(true);
    expect(out.endsWith("\n\nHello")).toBe(true);
  });

  it("leaves a turn that already carries a block alone", () => {
    const already = `${INTERNAL_CONTEXT_MARKER}\nsomething the last build wrote\n\nHello`;
    expect(prependAgentInternalEventContext(already, [EVENT])).toBe(already);
  });

  it("returns the body untouched when there is nothing to prepend", () => {
    expect(prependAgentInternalEventContext("Hello", [])).toBe("Hello");
    expect(prependAgentInternalEventContext("Hello", undefined)).toBe("Hello");
  });
});
