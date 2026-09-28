import { describe, expect, it } from "vitest";
import {
  formatSystemEntryText,
  normalizeSystemEntryMeta,
  SYSTEM_ENTRY_MEMORY_POLICY,
  SYSTEM_ENTRY_TYPE_VALUES,
  SYSTEM_EVENT_TEXT_PREFIX,
  systemEntryMemoryPolicy,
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

  it("refuses the retired caller entry kind: a caller's words are an ordinary user turn", () => {
    expect(normalizeSystemEntryMeta({ type: "caller", data: { callId: "call-1" } })).toBeUndefined();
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

  it("accepts a permission request's card and its answer", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("permission-request");
    expect(
      normalizeSystemEntryMeta({
        type: "permission-request",
        severity: "info",
        rollupKey: "permission-request:req-1",
        data: { source: "permission-request", event: "requested", requestId: "req-1", cardOnly: true },
      }),
    ).toMatchObject({ type: "permission-request", severity: "info" });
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

describe("SYSTEM_ENTRY_MEMORY_POLICY", () => {
  it("classifies every type in the catalogue and nothing else", () => {
    expect(Object.keys(SYSTEM_ENTRY_MEMORY_POLICY).toSorted()).toEqual([...SYSTEM_ENTRY_TYPE_VALUES].toSorted());
  });

  it("answers for a known type and has no answer for one the catalogue does not know", () => {
    expect(systemEntryMemoryPolicy("job-completion")).toBe("keep");
    expect(systemEntryMemoryPolicy("agent-turn-context")).toBe("omit");
    expect(systemEntryMemoryPolicy("retired-kind")).toBeUndefined();
    expect(systemEntryMemoryPolicy(undefined)).toBeUndefined();
  });
});
