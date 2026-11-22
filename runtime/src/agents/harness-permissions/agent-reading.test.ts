import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The security re-read of lane H (22 Nov 2026): two callers read a harness row
 * that cannot be read as "an ordinary agent". The harness rules then let
 * `agent:claude:main`, a harness agent's key that is no ACP chat, through to
 * Arc's own runner, and a `teammate` start naming `claude` took the ordinary
 * path. Now a seeded id needs no read, another agent is held to its `harness`
 * profile, and an agent with neither stays ordinary, so a database fault never
 * refuses every agent.
 */

const flags = vi.hoisted(() => ({ unreadable: false }));
vi.mock("../agent-harness/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-harness/store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) => {
      if (flags.unreadable) {
        throw new Error("database is locked");
      }
      return actual.getAgentHarness(agentId);
    },
    // The read the harness-agent state takes since Pi left (a row naming a harness this image no longer runs).
    getAgentHarnessOrUnavailable: (agentId: string) => {
      if (flags.unreadable) {
        throw new Error("database is locked");
      }
      return actual.getAgentHarnessOrUnavailable(agentId);
    },
  };
});
const started = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../team-chat/start-harness.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../team-chat/start-harness.js")>()),
  startHarnessTeammate: async (input: unknown) => {
    started.calls.push(input);
    return { status: "started" };
  },
}));

const { closePlayerOneDb } = await import("../../player-one-db/database.js");
const { recordChosenAgentProfile } = await import("../agent-profiles/store.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../agent-harness/store.js");
const { createTeammateTool } = await import("../tools/teammate-tool.js");
const { harnessSessionKeyAuthority, readHarnessAgentForRefusal } = await import("./index.js");

let stateDir = "";
let saved: string | undefined;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-reading-"));
  saved = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  flags.unreadable = false;
  started.calls.length = 0;
});

afterEach(() => {
  flags.unreadable = false;
  closePlayerOneDb();
  if (saved === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = saved;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("whether an agent counts as a harness agent for a refusal", () => {
  const facts = (state: "harness" | "ordinary" | "unreadable", profile?: string) => ({
    state: () => state,
    profile: () => profile,
  });

  it("reads the row when it can", () => {
    expect(readHarnessAgentForRefusal("robin", facts("harness"))).toBe("harness");
    expect(readHarnessAgentForRefusal("scout", facts("ordinary", "harness"))).toBe("ordinary");
    // An ordinary agent that took a seeded id before the seed stays ordinary when its row says so.
    expect(readHarnessAgentForRefusal("claude", facts("ordinary"))).toBe("ordinary");
  });

  it("with the row unreadable, counts a seeded id with no read, and another agent by its harness profile", () => {
    const noProfileRead = { state: () => "unreadable" as const, profile: vi.fn(() => undefined) };
    expect(readHarnessAgentForRefusal("claude", noProfileRead)).toBe("unreadable");
    expect(readHarnessAgentForRefusal("codex", noProfileRead)).toBe("unreadable");
    expect(noProfileRead.profile).not.toHaveBeenCalled();
    expect(readHarnessAgentForRefusal("robin", facts("unreadable", "harness"))).toBe("unreadable");
  });

  it("with the row unreadable, leaves every other agent ordinary: no blanket refusal during a fault", () => {
    expect(readHarnessAgentForRefusal("scout", facts("unreadable", "worker"))).toBe("ordinary");
    expect(readHarnessAgentForRefusal("main", facts("unreadable", undefined))).toBe("ordinary");
  });
});

describe("a harness agent's key that is no ACP chat, while its row cannot be read", () => {
  const authority = (sessionKey: string, agentId: string) =>
    harnessSessionKeyAuthority({ sessionKey, entry: undefined, agentId });

  it("is refused for a seeded id and for an agent whose profile is harness", async () => {
    await recordChosenAgentProfile({ agentId: "robin", profile: "harness" });
    flags.unreadable = true;
    expect(authority("agent:claude:main", "claude")).toBe("refused");
    expect(authority("agent:robin:main", "robin")).toBe("refused");
  });

  it("is still not the harness rules' to answer for an ordinary agent", async () => {
    await recordChosenAgentProfile({ agentId: "scout", profile: "worker" });
    flags.unreadable = true;
    expect(authority("agent:scout:main", "scout")).toBe("not_a_harness_key");
    expect(authority("agent:main:main", "main")).toBe("not_a_harness_key");
  });
});

describe("a teammate start naming a harness agent, while its row cannot be read", () => {
  const start = async (agentId: string) => {
    const tool = createTeammateTool({ agentSessionKey: "agent:main:main" });
    const result = await tool.execute("call-1", {
      action: "start",
      agentId,
      title: "Reviewing",
      message: "Review it.",
    });
    return JSON.stringify(result);
  };

  it("starts nothing, rather than an ordinary start of the harness agent", async () => {
    flags.unreadable = true;
    expect(await start("claude")).toContain("could not be read just now");
    expect(started.calls).toEqual([]);
  });

  it("CONTROL: with the row readable, the same start is a harness start", async () => {
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    await start("claude");
    expect(started.calls).toHaveLength(1);
  });
});
