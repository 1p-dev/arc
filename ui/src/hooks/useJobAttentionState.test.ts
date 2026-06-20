import { describe, expect, it } from "vitest";

import { shouldSuppressTaskEvent, type JobAttentionState } from "./useJobAttentionState";

const PRE_PARK = "2026-06-19T10:00:00.000Z";
const PARK = "2026-06-19T11:00:00.000Z";
const POST_PARK = "2026-06-19T11:30:00.000Z";

const working: JobAttentionState = { key: "working", attentionSince: null };
const completed: JobAttentionState = { key: "completed", attentionSince: null };
const failures: JobAttentionState = { key: "completed_with_failures", attentionSince: null };
const recovering: JobAttentionState = { key: "recovering", attentionSince: null };
const needsInput: JobAttentionState = { key: "needs_input", attentionSince: PARK };
const attention: JobAttentionState = { key: "attention", attentionSince: PARK };

describe("shouldSuppressTaskEvent", () => {
  it("does not suppress when the job is not in attention state", () => {
    expect(shouldSuppressTaskEvent(working, POST_PARK)).toBe(false);
    expect(shouldSuppressTaskEvent(completed, POST_PARK)).toBe(false);
    expect(shouldSuppressTaskEvent(recovering, POST_PARK)).toBe(false);
  });

  it("does NOT suppress completed_with_failures (operator wants the per-task trail)", () => {
    expect(shouldSuppressTaskEvent(failures, POST_PARK)).toBe(false);
  });

  it("suppresses task-event cards that arrive AT OR AFTER the attention timestamp", () => {
    expect(shouldSuppressTaskEvent(needsInput, POST_PARK)).toBe(true);
    expect(shouldSuppressTaskEvent(needsInput, PARK)).toBe(true);
    expect(shouldSuppressTaskEvent(attention, POST_PARK)).toBe(true);
  });

  it("does NOT suppress historical task-events that predate the attention raise", () => {
    expect(shouldSuppressTaskEvent(needsInput, PRE_PARK)).toBe(false);
    expect(shouldSuppressTaskEvent(attention, PRE_PARK)).toBe(false);
  });

  it("fails open when timestamps are missing or invalid", () => {
    expect(shouldSuppressTaskEvent(needsInput, null)).toBe(false);
    expect(shouldSuppressTaskEvent(needsInput, undefined)).toBe(false);
    expect(shouldSuppressTaskEvent({ key: "needs_input", attentionSince: null }, POST_PARK)).toBe(false);
    expect(shouldSuppressTaskEvent(needsInput, "not-a-real-date")).toBe(false);
  });
});
