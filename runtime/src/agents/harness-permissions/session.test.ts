import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { isAuthorizedAcpSession } from "./session.js";

/**
 * Who an ACP chat key may belong to (round contract 3): the harness itself, as
 * every harness chat before harness agents and the seeded `claude` and `codex`
 * have it, or a harness agent whose row names that harness. Anything else
 * carrying a harness's metadata is refused, so a session entry cannot make an
 * ordinary agent's key, or another harness agent's, drive a harness.
 */

function entry(harness: string): SessionEntry {
  return {
    sessionId: "s-1",
    updatedAt: 1,
    acp: {
      backend: "acpx",
      agent: harness,
      runtimeSessionName: "run-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
  };
}

beforeEach(() => {
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
});

describe("an ACP chat's key and its harness", () => {
  it("accepts today's chats, keyed by the harness they run on", () => {
    expect(isAuthorizedAcpSession("agent:claude:acp:4f1c", entry("claude"))).toBe(true);
    expect(isAuthorizedAcpSession("agent:codex:acp:4f1c", entry("codex"))).toBe(true);
  });

  it("accepts a harness agent's chat on the harness its row names", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", entry("claude"))).toBe(true);
    expect(isAuthorizedAcpSession("agent:Robin:acp:4f1c", entry("Claude"))).toBe(true);
  });

  it("refuses a harness agent's key carrying another harness", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", entry("codex"))).toBe(false);
  });

  it("refuses an ordinary agent's key carrying a harness's metadata", () => {
    expect(isAuthorizedAcpSession("agent:main:acp:4f1c", entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession("agent:scout:acp:4f1c", entry("codex"))).toBe(false);
  });

  it("refuses the reserved system agents, whatever their rows say", async () => {
    await setAgentHarness(defaultAgentHarnessRow("engram", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("passthrough", "claude"));
    expect(isAuthorizedAcpSession("agent:engram:acp:4f1c", entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession("agent:passthrough:acp:4f1c", entry("claude"))).toBe(false);
  });

  it("refuses a key that is no ACP key, and an entry with no session or no ACP metadata", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    expect(isAuthorizedAcpSession("agent:robin:main", entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", { ...entry("claude"), sessionId: " " })).toBe(false);
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", { sessionId: "s-1", updatedAt: 1 })).toBe(false);
    expect(isAuthorizedAcpSession(undefined, entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession(null, entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession("", entry("claude"))).toBe(false);
  });

  it("refuses a harness agent's chat while the rows cannot be read, and still takes today's", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", entry("claude"))).toBe(false);
    expect(isAuthorizedAcpSession("agent:claude:acp:4f1c", entry("claude"))).toBe(true);
  });

  it("authorizes a switched session from its runtime-recorded sessionTarget, while refusing mismatch, ordinary agents, and unreadable rows", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    const robinTarget = createSessionTarget({
      sessionKey: "agent:robin:acp:4f1c",
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(robinTarget.ok).toBe(true);
    if (!robinTarget.ok) {
      return;
    }
    const switchedCodex: SessionEntry = {
      ...entry("codex"),
      sessionTarget: robinTarget.target,
    };
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", switchedCodex)).toBe(true);
    // Tampered acp.agent that disagrees with recorded sessionTarget is refused.
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", { ...switchedCodex, acp: entry("claude").acp })).toBe(false);
    // An ordinary agent (no agent_harness row) is still refused even with its own harness sessionTarget.
    const scoutTarget = createSessionTarget({
      sessionKey: "agent:scout:acp:4f1c",
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(scoutTarget.ok).toBe(true);
    if (scoutTarget.ok) {
      expect(
        isAuthorizedAcpSession("agent:scout:acp:4f1c", { ...entry("codex"), sessionTarget: scoutTarget.target }),
      ).toBe(false);
    }
    // Unreadable agent_harness table refuses even with a recorded sessionTarget.
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(isAuthorizedAcpSession("agent:robin:acp:4f1c", switchedCodex)).toBe(false);
  });
});
