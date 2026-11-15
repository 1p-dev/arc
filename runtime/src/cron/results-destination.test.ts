import { describe, expect, it } from "vitest";
import { describeCronResultsDestination, withCronResultsDestination } from "./results-destination.js";
import type { CronJob } from "./types.js";

const AGENT_TURN = { kind: "agentTurn", message: "summarise the week" } as const;

function job(overrides: Partial<CronJob>): CronJob {
  return { id: "job-1", sessionTarget: "isolated", payload: AGENT_TURN, ...overrides } as CronJob;
}

describe("describeCronResultsDestination", () => {
  it("names the run history for an isolated task that sends nothing", () => {
    const text = describeCronResultsDestination(job({ delivery: { mode: "none" } }));
    expect(text).toContain("run history");
    expect(text).toContain('jobId "job-1"');
  });

  it("names a named channel and recipient", () => {
    expect(describeCronResultsDestination(job({ delivery: { mode: "announce", channel: "telegram", to: "42" } }))).toBe(
      "Each run's answer is sent on telegram to 42.",
    );
  });

  it("names a recipient given without a channel", () => {
    expect(describeCronResultsDestination(job({ delivery: { mode: "announce", to: "+15550001111" } }))).toBe(
      "Each run's answer is sent to +15550001111.",
    );
  });

  it("names the task's own conversation for an unnamed announce", () => {
    expect(describeCronResultsDestination(job({ delivery: { mode: "announce" } }))).toContain(
      "the conversation this task belongs to",
    );
  });

  it("names the bound chat for a task that runs in a chat", () => {
    expect(describeCronResultsDestination(job({ sessionTarget: "session:agent:main:webchat:abc" }))).toContain(
      "its answer appears there",
    );
  });

  it("says a chat delivery's answers come back into this chat", () => {
    const words = describeCronResultsDestination(
      job({ delivery: { mode: "chat", sessionKey: "agent:main:aa:chat-1" } }),
    );
    expect(words).toContain("back into this chat");
    expect(words).toContain("starts no turn");
  });

  it("names the webhook URL", () => {
    expect(
      describeCronResultsDestination(job({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } })),
    ).toBe("Each run's answer is POSTed to https://example.invalid/hook.");
  });
});

describe("withCronResultsDestination", () => {
  it("passes through an answer that is not a job", () => {
    expect(withCronResultsDestination({ ok: true })).toEqual({ ok: true });
  });
});
