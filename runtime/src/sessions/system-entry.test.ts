import { describe, expect, it } from "vitest";
import {
  CALLER_UNKNOWN_NUMBER,
  formatCallerLabel,
  formatSystemEntryText,
  normalizeSystemEntryMeta,
  readCallerEntryData,
  SYSTEM_ENTRY_TYPE_VALUES,
  SYSTEM_EVENT_TEXT_PREFIX,
  systemForwardingPolicy,
} from "./system-entry.js";

describe("systemForwardingPolicy", () => {
  it("forwards every system-entry type", () => {
    expect(systemForwardingPolicy("rate-limit").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("billing").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("context-overflow").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("run-incomplete").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("resource-pressure").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("mode-change").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("engram-session-context").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("onboarding-kickoff").forwardToModel).toBe(true);
    expect(systemForwardingPolicy("audio-transcript-ready").forwardToModel).toBe(true);
  });
});

describe("formatSystemEntryText", () => {
  it("prefixes plain text", () => {
    expect(formatSystemEntryText("Rate limit reached")).toBe(`${SYSTEM_EVENT_TEXT_PREFIX} Rate limit reached`);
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
      modelContextLimit: 2,
      data: { httpStatus: 429 },
    });
    expect(meta).toEqual({
      type: "rate-limit",
      severity: "info",
      forwardToModel: true,
      rollupKey: "anthropic:rate-limit",
      modelContextLimit: 2,
      data: { httpStatus: 429 },
    });
  });

  it("accepts a caller entry and reads its call id and number", () => {
    const meta = normalizeSystemEntryMeta({
      type: "caller",
      data: { callId: "call-1", from: " +44 20 7946 0000 " },
    });
    expect(meta).toMatchObject({ type: "caller", severity: "info", forwardToModel: true });
    expect(readCallerEntryData(meta!)).toEqual({ callId: "call-1", from: "+44 20 7946 0000" });
  });

  it("reads no caller data off another entry type or a caller entry without its call id", () => {
    expect(readCallerEntryData({ type: "mode-change", data: { callId: "call-1", from: "+1" } })).toBeUndefined();
    expect(readCallerEntryData({ type: "caller", data: { from: "+1" } })).toBeUndefined();
    expect(readCallerEntryData({ type: "caller", data: { callId: "call-2" } })).toEqual({ callId: "call-2" });
  });

  it("accepts the typed Engram session context entry", () => {
    expect(
      normalizeSystemEntryMeta({
        type: "engram-session-context",
        data: { memorySlug: "research", files: [{ name: "READ.md" }] },
      }),
    ).toMatchObject({
      type: "engram-session-context",
      severity: "info",
      forwardToModel: true,
    });
  });

  it("accepts a connection setup callback", () => {
    expect(normalizeSystemEntryMeta({ type: "connection-setup" })).toMatchObject({
      type: "connection-setup",
      severity: "info",
      forwardToModel: true,
    });
  });

  it("accepts a browser control request callback", () => {
    expect(normalizeSystemEntryMeta({ type: "browser-control-request" })).toMatchObject({
      type: "browser-control-request",
      severity: "info",
      forwardToModel: true,
    });
  });

  it("accepts the onboarding kickoff turn", () => {
    expect(normalizeSystemEntryMeta({ type: "onboarding-kickoff" })).toMatchObject({
      type: "onboarding-kickoff",
      severity: "info",
      forwardToModel: true,
    });
  });

  it("accepts the audio transcript hand-off turn", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("audio-transcript-ready");
    expect(
      normalizeSystemEntryMeta({
        type: "audio-transcript-ready",
        data: {
          source: "audio-transcript",
          path: "attachments/transcripts/audio-transcript-example.txt",
          bytes: 142_271,
        },
      }),
    ).toMatchObject({
      type: "audio-transcript-ready",
      severity: "info",
      forwardToModel: true,
    });
  });

  it("accepts the bounded compaction warning metadata", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("compaction-warning");
    expect(
      normalizeSystemEntryMeta({
        type: "compaction-warning",
        severity: "warn",
        rollupKey: "compaction:warning",
        modelContextLimit: 1,
        data: { projectedTokens: 171_000, generation: "none:test/model" },
      }),
    ).toEqual({
      type: "compaction-warning",
      severity: "warn",
      forwardToModel: true,
      rollupKey: "compaction:warning",
      modelContextLimit: 1,
      data: { projectedTokens: 171_000, generation: "none:test/model" },
    });
  });

  it("ignores invalid model context limits", () => {
    expect(normalizeSystemEntryMeta({ type: "mode-change", modelContextLimit: 0 })?.modelContextLimit).toBeUndefined();
    expect(
      normalizeSystemEntryMeta({ type: "mode-change", modelContextLimit: 1.5 })?.modelContextLimit,
    ).toBeUndefined();
  });

  it("upgrades absent and legacy false flags to the always-visible policy", () => {
    expect(normalizeSystemEntryMeta({ type: "context-overflow" })?.forwardToModel).toBe(true);
    expect(normalizeSystemEntryMeta({ type: "system-notice", forwardToModel: false })?.forwardToModel).toBe(true);
    expect(normalizeSystemEntryMeta({ type: "rate-limit" })?.forwardToModel).toBe(true);
  });
});

describe("formatCallerLabel", () => {
  it("names the caller by number", () => {
    expect(formatCallerLabel("+44 20 7946 0000")).toBe("Caller (+44 20 7946 0000)");
  });

  it("reads a withheld number as unknown", () => {
    expect(formatCallerLabel(undefined)).toBe(`Caller (${CALLER_UNKNOWN_NUMBER})`);
    expect(formatCallerLabel("   ")).toBe(`Caller (${CALLER_UNKNOWN_NUMBER})`);
  });

  it("keeps caller id to one line and says so when it cuts it", () => {
    expect(formatCallerLabel("+1 555\n0100\tAcme")).toBe("Caller (+1 555 0100 Acme)");
    const label = formatCallerLabel("x".repeat(400));
    expect(label).not.toContain("x".repeat(65));
    expect(label).toContain("truncated at 64 characters");
  });
});
