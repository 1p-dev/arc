import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { harnessReuseAdviceFor } from "./harness-delivery.js";

/**
 * Extended teammate-send reuse advice (T-1202-runtime-flags-stale-waits-and-overloaded-workers):
 * preserves R3 wording for large harnesses while extending advice to job/task counts,
 * embedded workers (fresh totalTokens, 80% window, 2 compactions), and never advising on managers.
 */

const LEAD = "agent:arc-manager:subagent:lead";
const HARNESS = "agent:claude:acp:w1";
const EMBEDDED = "agent:general:subagent:a2a-w2";

describe("harnessReuseAdviceFor (extended to task counts and embedded workers)", () => {
  it("preserves exact R3 wording for a harness triggered only by >200k tokens", () => {
    const entry = {
      sessionId: "s1",
      updatedAt: 1,
      spawnedBy: LEAD,
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "s1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      harnessContextFill: { used: 476_000, size: 1_000_000, at: 1, turns: 2 },
    } as SessionEntry;

    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: HARNESS,
        fromSessionKey: LEAD,
        readEntry: () => entry,
        countTasks: () => 1,
      }),
    ).toBe(
      "This coder carries 476k. A new piece of work does better on a fresh coder; a follow-up on this coder's own work still goes to this coder.",
    );
  });

  it("advises a lead when a harness carries <200k tokens but has taken on 3+ distinct tasks", () => {
    const entry = {
      sessionId: "s1",
      updatedAt: 1,
      spawnedBy: LEAD,
      role: "worker",
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "s1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      harnessContextFill: { used: 95_000, size: 1_000_000, at: 1, turns: 4 },
    } as SessionEntry;

    const advice = harnessReuseAdviceFor({
      outlook: undefined,
      sessionKey: HARNESS,
      fromSessionKey: LEAD,
      readEntry: () => entry,
      countTasks: () => 3,
    });
    expect(advice).toContain("3 open tasks");
    expect(advice).toContain("fresh");
  });

  it("advises a lead on an embedded worker carrying >200k fresh tokens, >=80% window, >=2 compactions, or >=3 tasks", () => {
    const base = {
      sessionId: "s-emb",
      updatedAt: 1,
      spawnedBy: LEAD,
      role: "worker",
    } as SessionEntry;

    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: EMBEDDED,
        fromSessionKey: LEAD,
        readEntry: () => ({ ...base, totalTokens: 225_000, totalTokensFresh: true }),
        countTasks: () => 1,
      }),
    ).toContain("225k");

    // Stale totalTokens without compactions/tasks -> no advice
    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: EMBEDDED,
        fromSessionKey: LEAD,
        readEntry: () => ({ ...base, totalTokens: 225_000, totalTokensFresh: false, compactionCount: 0 }),
        countTasks: () => 1,
      }),
    ).toBeUndefined();

    // 2 compactions -> advice
    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: EMBEDDED,
        fromSessionKey: LEAD,
        readEntry: () => ({ ...base, compactionCount: 2 }),
        countTasks: () => 1,
      }),
    ).toContain("2 compactions");

    // 80% of 128k window -> advice
    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: EMBEDDED,
        fromSessionKey: LEAD,
        readEntry: () => ({ ...base, totalTokens: 105_000, totalTokensFresh: true, contextTokens: 128_000 }),
        countTasks: () => 1,
      }),
    ).toContain("82%");
  });

  it("never advises against reusing a division lead (role: manager)", () => {
    const manager = {
      sessionId: "s-mgr",
      updatedAt: 1,
      spawnedBy: "agent:main:aa:root",
      role: "manager",
      totalTokens: 320_000,
      totalTokensFresh: true,
      compactionCount: 4,
    } as SessionEntry;

    expect(
      harnessReuseAdviceFor({
        outlook: undefined,
        sessionKey: LEAD,
        fromSessionKey: "agent:main:aa:root",
        readEntry: () => manager,
        countTasks: () => 20,
      }),
    ).toBeUndefined();
  });
});
