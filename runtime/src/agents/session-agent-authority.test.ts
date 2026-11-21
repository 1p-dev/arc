import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./agent-harness/store.js";
import { isAuthorizedSessionAgent } from "./session-agent-authority.js";

const cfg = { agents: { list: [{ id: "main" }, { id: "scout" }] } } as PlayerOneConfig;

function acpEntry(agent: string): SessionEntry {
  return {
    sessionId: "acp-session",
    updatedAt: 1,
    acp: {
      backend: "acpx",
      agent,
      runtimeSessionName: "runtime",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
  };
}

describe("session agent authority", () => {
  it("accepts registered ordinary agents and rejects deleted or malformed principals", () => {
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: "agent:scout:main" })).toBe(true);
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: "agent:ghost:main" })).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: "agent:../../:main" })).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: "agent::main:x" })).toBe(false);
  });

  it("requires matching initialized ACP metadata and excludes reserved system agents", () => {
    expect(
      isAuthorizedSessionAgent({
        cfg,
        sessionKey: "agent:claude:acp:child",
        entry: acpEntry("claude"),
      }),
    ).toBe(true);
    expect(
      isAuthorizedSessionAgent({
        cfg,
        sessionKey: "agent:claude:acp:child",
        entry: acpEntry("codex"),
      }),
    ).toBe(false);
    expect(
      isAuthorizedSessionAgent({
        cfg,
        sessionKey: "agent:passthrough:acp:child",
        entry: acpEntry("passthrough"),
      }),
    ).toBe(false);
    expect(
      isAuthorizedSessionAgent({
        cfg,
        sessionKey: "agent:engram:acp:child",
        entry: acpEntry("engram"),
      }),
    ).toBe(false);
  });
});

// Plan `harness-agents`, part 2: a registered harness agent runs only on its
// harness, so the keys of its that are no ACP chat start nothing.
describe("session agent authority for harness agents", () => {
  const withRobin = { agents: { list: [{ id: "main" }, { id: "robin" }, { id: "claude" }] } } as PlayerOneConfig;

  afterEach(() => {
    closePlayerOneDb();
  });

  it("refuses a harness agent's key that is no ACP chat, whatever its registration", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    expect(isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:robin:main" })).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:claude:main" })).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:robin:aa:4f1c" })).toBe(false);
  });

  it("accepts its ACP chat on its own harness, and an ordinary agent's key as before", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    expect(
      isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:robin:acp:4f1c", entry: acpEntry("codex") }),
    ).toBe(true);
    expect(
      isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:robin:acp:4f1c", entry: acpEntry("claude") }),
    ).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg: withRobin, sessionKey: "agent:main:main" })).toBe(true);
  });
});
