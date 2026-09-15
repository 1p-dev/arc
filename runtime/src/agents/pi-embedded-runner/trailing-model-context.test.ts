import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getEphemeralModelContent, withTrailingModelContext } from "./trailing-model-context.js";

describe("trailing model context", () => {
  const baseContext = (): Context =>
    ({
      messages: [
        { role: "user", content: "stable question" },
        { role: "assistant", content: "stable answer" },
      ],
    }) as unknown as Context;

  it("appends the context as a hidden system entry at the tail", () => {
    const next = withTrailingModelContext(
      baseContext(),
      '[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]',
    );

    expect(next.messages).toHaveLength(3);
    const entry = next.messages[2] as unknown as Record<string, any>;
    expect(entry.role).toBe("user");
    expect(entry.content).toBe('[system] [Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]');
    expect(entry.provenance).toEqual({ kind: "internal_system" });
    expect(entry.openclawSystem.type).toBe("agent-turn-context");
  });

  // The whole point of the mechanism: a value recomputed every turn must not
  // land in the durable transcript, or it inflates the very threads this
  // exists to shrink (one long coordinator thread already carries 226
  // persisted per-turn time entries). The caller's array is the SessionManager
  // copy; only the returned Context goes to the provider.
  it("never mutates the caller's message array", () => {
    const context = baseContext();
    const before = context.messages;
    const beforeLength = before.length;

    const next = withTrailingModelContext(context, "counters");

    expect(context.messages).toBe(before);
    expect(context.messages).toHaveLength(beforeLength);
    expect(next.messages).not.toBe(before);
  });

  // The BODY, not the `[system] ...` text `buildSystemEntryMessage` produced.
  // The per-call sanitiser re-labels every typed entry on the way out, so the
  // payload carries `[System message]\n\n<body>` and a registration of the
  // framed text matches nothing -- which is how the relocation silently became
  // a no-op and the message cache was lost on every step of a turn.
  it("registers the context body as ephemeral, not the framed entry text", () => {
    const next = withTrailingModelContext(baseContext(), "counters");
    expect(getEphemeralModelContent(next)).toEqual(["counters"]);
  });

  it("registers a body the re-labelled payload text still contains", () => {
    const next = withTrailingModelContext(baseContext(), "counters");
    const registered = getEphemeralModelContent(next) ?? [];
    const relabelled = "[System message]\n\ncounters";

    expect(registered).not.toHaveLength(0);
    expect(registered.every((text) => relabelled.includes(text))).toBe(true);
  });

  it("accumulates registrations so a later injection cannot erase an earlier one", () => {
    const once = withTrailingModelContext(baseContext(), "first");
    const twice = withTrailingModelContext(once, "second");

    expect(getEphemeralModelContent(twice)).toEqual(["first", "second"]);
    expect(twice.messages).toHaveLength(4);
  });

  it("returns the context untouched when there is nothing to add", () => {
    const context = baseContext();
    expect(withTrailingModelContext(context, "   ")).toBe(context);
    expect(getEphemeralModelContent(context)).toBeUndefined();
  });
});
