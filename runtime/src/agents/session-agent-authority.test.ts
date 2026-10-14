import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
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
