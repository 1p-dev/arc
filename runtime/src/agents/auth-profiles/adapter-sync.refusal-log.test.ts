import { beforeEach, describe, expect, it } from "vitest";
import { refusalLinesToLog, resetAdapterSyncRefusalLogForTests } from "./adapter-sync.js";

const HELD = { profileId: "anthropic:via:cliproxy:a5", reason: "hand-made-profile" as const };

describe("adapter sync refusal log (T-1206)", () => {
  beforeEach(() => resetAdapterSyncRefusalLogForTests());

  it("logs a standing refusal when it starts and when it ends, not on every sync", () => {
    const first = refusalLinesToLog("cliproxy:default", [HELD]);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("a direct sign-in holds this id");
    expect(refusalLinesToLog("cliproxy:default", [HELD])).toEqual([]);
    expect(refusalLinesToLog("cliproxy:default", [HELD])).toEqual([]);
    expect(refusalLinesToLog("cliproxy:default", [])).toEqual([
      "virtual account no longer refused anthropic:via:cliproxy:a5 (hand-made-profile)",
    ]);
    expect(refusalLinesToLog("cliproxy:default", [HELD])).toHaveLength(1);
  });

  it("keeps each connection's refusals apart and logs a new one beside a standing one", () => {
    refusalLinesToLog("cliproxy:default", [HELD]);
    expect(refusalLinesToLog("cliproxy:other", [HELD])).toHaveLength(1);
    const other = { profileId: "openai-codex:via:cliproxy:a6", reason: "invalid-snapshot" as const };
    expect(refusalLinesToLog("cliproxy:default", [HELD, other])).toEqual([
      "virtual account refused openai-codex:via:cliproxy:a6 (invalid-snapshot)",
    ]);
  });
});
