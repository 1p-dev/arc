import { describe, expect, it } from "vitest";

import { applyInputDefaults } from "../../easyclaw/src/agents/tools/dynamic/executor.js";
import type { DynamicToolDefinition } from "../../easyclaw/src/agents/tools/dynamic/schema.js";

// A booking-style tool schema: `start` required; `attendee_email` and
// `description` optional WITH a default of "" (the pattern the tool-author
// skill pushes); `priority` optional with a numeric default; `note` optional
// with NO default. Mirrors the sandbox_create_booking tool from the live Tala
// session where omitting an optional field used to hard-fail template resolution.
// Typed as the definition's own schema slot, so `type` stays the literal
// "object" the executor requires rather than widening to `string`.
const schema: DynamicToolDefinition["input_schema"] = {
  type: "object",
  required: ["start"],
  properties: {
    start: { type: "string" },
    attendee_email: { type: "string", format: "email", default: "" },
    description: { type: "string", default: "" },
    priority: { type: "number", default: 3 },
    note: { type: "string" },
  },
  additionalProperties: false,
};

describe("applyInputDefaults (dynamic-tool executor)", () => {
  it("fills omitted optional fields from their schema default", () => {
    const out = applyInputDefaults(schema, { start: "2026-07-04T10:00" });
    // Omitted optionals resolve to their default instead of throwing at
    // substitution ("template '{{input.x}}' resolved to null/undefined").
    expect(out.attendee_email).toBe("");
    expect(out.description).toBe("");
    expect(out.priority).toBe(3);
    expect(out.start).toBe("2026-07-04T10:00");
  });

  it("never overrides a value the caller actually sent", () => {
    const out = applyInputDefaults(schema, {
      start: "x",
      attendee_email: "a@b.com",
      priority: 9,
    });
    expect(out.attendee_email).toBe("a@b.com");
    expect(out.priority).toBe(9);
  });

  it("leaves optional fields with NO declared default absent", () => {
    // `note` has no default, so it stays absent — referencing it in a template
    // is still an author error (fail loud), not silently coerced.
    const out = applyInputDefaults(schema, { start: "x" });
    expect("note" in out).toBe(false);
  });

  it("does not mutate the caller's input object", () => {
    const input: Record<string, unknown> = { start: "x" };
    applyInputDefaults(schema, input);
    expect("attendee_email" in input).toBe(false);
  });
});
