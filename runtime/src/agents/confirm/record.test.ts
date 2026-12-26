import { describe, expect, it } from "vitest";
import { recordConfirmedCall } from "./record.js";

type Entry = { text: string; data: Record<string, unknown> };

async function record(operatorSummary?: string): Promise<Entry> {
  const entries: Entry[] = [];
  await recordConfirmedCall(
    {
      kind: "harness:agent-use",
      tool: "providers",
      summary: "that this would stop your agents using vendor:acct-1a2b3c4d5e",
      ...(operatorSummary ? { operatorSummary } : {}),
      reason: "Not for agents.",
      sessionKey: "agent:main:main",
      runId: "run-1",
    },
    { deliver: async (entry) => void entries.push(entry) },
  );
  expect(entries).toHaveLength(1);
  return entries[0];
}

describe("a confirmed call's entry", () => {
  it("keeps the operator's words in its data and out of its text", async () => {
    const entry = await record("that this would stop your agents using vendor:pat-work");
    expect(entry.text).toContain("vendor:acct-1a2b3c4d5e");
    expect(entry.text).not.toContain("pat-work");
    expect(entry.data).toMatchObject({
      summary: expect.stringContaining("vendor:acct-1a2b3c4d5e"),
      operatorSummary: expect.stringContaining("vendor:pat-work"),
    });
  });

  it("has one wording when there is no other", async () => {
    expect((await record()).data).not.toHaveProperty("operatorSummary");
  });
});
