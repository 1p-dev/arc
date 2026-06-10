import { describe, expect, it } from "vitest";
import {
  formatSystemEntryText,
  normalizeSystemEntryMeta,
  SYSTEM_EVENT_TEXT_PREFIX,
  systemForwardingPolicy,
} from "./system-entry.js";

describe("systemForwardingPolicy", () => {
  it("forwards by default", () => {
    expect(systemForwardingPolicy("rate-limit").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("billing").forwardToModel).toBe(true);
  });
  it("keeps context-overflow off the wire (compaction handles it)", () => {
    expect(systemForwardingPolicy("context-overflow").forwardToModel).toBe(false);
  });
});

describe("formatSystemEntryText", () => {
  it("prefixes plain text", () => {
    expect(formatSystemEntryText("Rate limit reached")).toBe(
      `${SYSTEM_EVENT_TEXT_PREFIX} Rate limit reached`,
    );
  });
  it("is idempotent when already prefixed", () => {
    const once = formatSystemEntryText("boom");
    expect(formatSystemEntryText(once)).toBe(once);
  });
});

describe("normalizeSystemEntryMeta", () => {
  it("returns undefined for non-system values", () => {
    expect(normalizeSystemEntryMeta(undefined)).toBeUndefined();
    expect(normalizeSystemEntryMeta({})).toBeUndefined();
    expect(normalizeSystemEntryMeta({ type: "not-a-type" })).toBeUndefined();
    expect(normalizeSystemEntryMeta("rate-limit")).toBeUndefined();
  });

  it("normalizes a full entry and defaults severity", () => {
    const meta = normalizeSystemEntryMeta({
      type: "rate-limit",
      forwardToModel: true,
      rollupKey: "anthropic:rate-limit",
      data: { httpStatus: 429 },
    });
    expect(meta).toEqual({
      type: "rate-limit",
      severity: "info",
      forwardToModel: true,
      rollupKey: "anthropic:rate-limit",
      data: { httpStatus: 429 },
    });
  });

  it("falls back to policy when forwardToModel is absent", () => {
    expect(normalizeSystemEntryMeta({ type: "context-overflow" })?.forwardToModel).toBe(false);
    expect(normalizeSystemEntryMeta({ type: "rate-limit" })?.forwardToModel).toBe(true);
  });
});
