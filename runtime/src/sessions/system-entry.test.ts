import { describe, expect, it } from "vitest";
import {
  formatSystemEntryText,
  normalizeSystemEntryMeta,
  SYSTEM_ENTRY_MEMORY_POLICY,
  SYSTEM_ENTRY_ROLE_POLICY,
  SYSTEM_ENTRY_TYPE_VALUES,
  SYSTEM_EVENT_TEXT_PREFIX,
  systemEntryMemoryPolicy,
  systemEntryModelRole,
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

describe("SYSTEM_ENTRY_ROLE_POLICY", () => {
  it("declares every type in the catalogue and nothing else", () => {
    expect(Object.keys(SYSTEM_ENTRY_ROLE_POLICY).toSorted()).toEqual([...SYSTEM_ENTRY_TYPE_VALUES].toSorted());
  });

  it("lets only the types that carry nobody else's words out in the system role", () => {
    // A type joins this list with a reason in the table: what its text can hold, and who chooses it.
    expect(SYSTEM_ENTRY_TYPE_VALUES.filter((type) => SYSTEM_ENTRY_ROLE_POLICY[type] === "system").toSorted()).toEqual([
      "a2a-undelivered",
      "abort",
      "agent-turn-context",
      "browser-control-request",
      "browser-handback",
      "cli-watchdog",
      "compaction",
      "compaction-warning",
      "connection-setup",
      "context-notice",
      "disk-safeguard",
      "harness-model",
      "inline-user-turn-rejected",
      "job-cancelled-stop",
      "mode-change",
      "post-compaction-check",
      "pre-compaction-check",
      "run-incomplete",
      "session-input-failed",
      "team-chat-guidance",
      "tool-call-recovery",
      "tool-guard",
      "user-prompt-answer-unverified",
      "worker-cancelled",
      "worker-resumed",
    ]);
  });

  it("keeps a phone call's entry out of it, which names the caller as the phone provider did", () => {
    expect(systemEntryModelRole({ type: "mode-change", data: { transport: "telephony" } })).toBe("user");
    expect(systemEntryModelRole({ type: "mode-change", data: { transport: "webrtc" } })).toBe("system");
    expect(systemEntryModelRole({ type: "mode-change" })).toBe("system");
  });

  it("lets a turn's own context out in it for its rules alone", () => {
    expect(systemEntryModelRole({ type: "agent-turn-context", data: { part: "rules" } })).toBe("system");
    expect(systemEntryModelRole({ type: "agent-turn-context", data: { part: "quoted" } })).toBe("user");
    // Written before there were two parts, or with one nobody knows.
    expect(systemEntryModelRole({ type: "agent-turn-context" })).toBe("user");
    expect(systemEntryModelRole({ type: "agent-turn-context", data: { part: "other" } })).toBe("user");
  });
});
