import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { announcePickYield, resetTurnPicksForTests, turnPickOf } from "./picked-account.js";

const SESSION = "agent:main:acp:claude-1";
const PICKED = "anthropic:jane.doe@example.com";
const SERVED = "anthropic:sam@example.com";

const store = {
  version: 1,
  profiles: {
    [PICKED]: { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok: inert fixture
    [SERVED]: { type: "api_key", provider: "anthropic", key: "test-b" }, // secret-scan-ok: inert fixture
  },
} as AuthProfileStore;

/** The notice a chat gets when another account serves in place of the named one. */
function noticeUnder(mode: "all" | "off"): Record<string, unknown> {
  const events: Array<Record<string, unknown>> = [];
  const stop = onAgentEvent((event) => {
    if (event.data.phase === "account_failover") {
      events.push(event.data);
    }
  });
  try {
    announcePickYield({
      cfg: { agents: { defaults: { sandbox: { mode } } } } as PlayerOneConfig,
      turn: turnPickOf(SESSION, `run-${mode}`, { profileId: PICKED, provider: "anthropic" }),
      sessionKey: SESSION,
      store,
      picked: PICKED,
      served: SERVED,
      unavailable: true,
    });
  } finally {
    stop();
  }
  expect(events).toHaveLength(1);
  return events[0] ?? {};
}

describe("the notice that another account serves in place of the named one", () => {
  afterEach(() => {
    resetTurnPicksForTests();
  });

  it("names both accounts by their stand-ins in a sandboxed session, the operator's sentence apart", () => {
    const { operatorText, ...agentSide } = noticeUnder("all");
    expect(JSON.stringify(agentSide)).not.toMatch(/jane|sam@|example\.com/u);
    expect(agentSide.fromProfileId).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(agentSide.toProfileId).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(String(operatorText)).toContain("jane");
  });

  it("is unchanged in any other session", () => {
    const notice = noticeUnder("off");
    expect(notice).toMatchObject({ fromProfileId: PICKED, toProfileId: SERVED });
    expect(notice.operatorText).toBeUndefined();
  });
});
