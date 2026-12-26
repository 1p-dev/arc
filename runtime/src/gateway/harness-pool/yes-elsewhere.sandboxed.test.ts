import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { resetTurnPicksForTests, turnPickOf } from "./picked-account.js";
import { announceYesElsewhere } from "./yes-elsewhere.js";

const SESSION = "agent:main:acp:claude-1";
const LEFT = "anthropic:jane.doe@example.com";
const SERVED = "anthropic:sam@example.com";

const store = {
  version: 1,
  profiles: {
    [LEFT]: { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok: inert fixture
    [SERVED]: { type: "api_key", provider: "anthropic", key: "test-b" }, // secret-scan-ok: inert fixture
  },
} as AuthProfileStore;

/** The line a chat gets when the account it was on no longer pays for it. */
function lineUnder(mode: "all" | "off"): Record<string, unknown> {
  const events: Array<Record<string, unknown>> = [];
  const stop = onAgentEvent((event) => {
    if (event.data.phase === "account_failover") {
      events.push(event.data);
    }
  });
  try {
    announceYesElsewhere({
      cfg: { agents: { defaults: { sandbox: { mode } } } } as PlayerOneConfig,
      turn: turnPickOf(SESSION, `run-${mode}`, undefined),
      sessionKey: SESSION,
      store,
      from: LEFT,
      served: SERVED,
    });
  } finally {
    stop();
  }
  expect(events).toHaveLength(1);
  return events[0] ?? {};
}

describe("the line that another account pays for a chat whose own no longer does", () => {
  afterEach(() => {
    resetTurnPicksForTests();
  });

  it("names both accounts by their stand-ins in a sandboxed session, the operator's sentence apart", () => {
    const { operatorText, ...agentSide } = lineUnder("all");
    expect(JSON.stringify(agentSide)).not.toMatch(/jane|sam@|example\.com/u);
    expect(agentSide.fromProfileId).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(agentSide.toProfileId).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(String(operatorText)).toContain("jane");
  });

  it("names them as the operator does in any other session", () => {
    const line = lineUnder("off");
    expect(line).toMatchObject({ fromProfileId: LEFT, toProfileId: SERVED });
    expect(line.operatorText).toBeUndefined();
  });
});
