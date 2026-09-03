import { describe, expect, it } from "vitest";
import { normaliseUsageLog } from "@/lib/usage-log";

// The call log is a gateway contract read by a table that must not blank out a
// row because one field arrived in an unexpected shape.

describe("normaliseUsageLog", () => {
  it("coerces a full event row", () => {
    const result = normaliseUsageLog({
      events: [
        {
          id: 7,
          ts: 1_700_000_000_000,
          source: "proxy-call",
          subjectId: "ak_one",
          sessionKey: null,
          model: "openai/gpt-5",
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 5,
          cacheWriteTokens: 1,
          totalTokens: 126,
          costUsd: 0.004,
          durationMs: 1200,
          outcome: "ok",
          streaming: true,
          promptChars: 512,
          promptMsgs: 3,
          promptSha: "abcdef0123456789",
          preview: "summarise this invoice",
        },
      ],
      total: 1,
      limit: 50,
      skip: 0,
    });

    expect(result.events[0]).toEqual({
      id: 7,
      ts: 1_700_000_000_000,
      source: "proxy-call",
      subjectId: "ak_one",
      sessionKey: null,
      model: "openai/gpt-5",
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 126,
      costUsd: 0.004,
      durationMs: 1200,
      outcome: "ok",
      streaming: true,
      promptChars: 512,
      promptMsgs: 3,
      promptSha: "abcdef0123456789",
      preview: "summarise this invoice",
    });
    expect(result.total).toBe(1);
  });

  it("derives a missing total from the token split", () => {
    const [event] = normaliseUsageLog({
      events: [{ id: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 }],
    }).events;

    expect(event?.totalTokens).toBe(17);
  });

  it("keeps a failed call visible with no tokens and no cost", () => {
    const [event] = normaliseUsageLog({
      events: [{ id: 2, outcome: "error", costUsd: 0, model: "openai/gpt-5" }],
    }).events;

    expect(event).toMatchObject({ outcome: "error", costUsd: 0, totalTokens: 0 });
  });

  it("treats an unknown outcome as completed rather than dropping the row", () => {
    const [event] = normaliseUsageLog({ events: [{ id: 3, outcome: "weird" }] }).events;

    expect(event?.outcome).toBe("ok");
  });

  it("labels a blank model rather than rendering a gap", () => {
    const [event] = normaliseUsageLog({ events: [{ id: 4, model: "   " }] }).events;

    expect(event?.model).toBe("unknown");
  });

  it("nulls an absent excerpt instead of showing an empty string", () => {
    const [event] = normaliseUsageLog({ events: [{ id: 5, preview: "", promptSha: "" }] }).events;

    expect(event?.preview).toBeNull();
    expect(event?.promptSha).toBeNull();
  });

  it("survives a payload that is missing, empty or the wrong shape", () => {
    expect(normaliseUsageLog(undefined)).toEqual({ events: [], total: 0, limit: 0, skip: 0 });
    expect(normaliseUsageLog({ events: "nope" }).events).toEqual([]);
    expect(normaliseUsageLog({ events: [null, 3, "x"] }).events).toEqual([]);
  });

  it("does not invent a duration when the runtime did not record one", () => {
    const [event] = normaliseUsageLog({ events: [{ id: 6 }] }).events;

    expect(event?.durationMs).toBeNull();
    expect(event?.promptChars).toBeNull();
  });
});
