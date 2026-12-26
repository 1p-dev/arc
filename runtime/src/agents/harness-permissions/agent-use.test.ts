/**
 * Only a person's own chat gives a harness agent work while its account's "Let my agents use it" switch is off
 * (`harness-permissions/agent-use.ts`, A-1127-11; Frank, 27 Nov 2026). Each case is one way work reaches a harness
 * agent, judged from the turn's origin stamp and the message's provenance as its door resolved them.
 */

import { describe, expect, it, vi } from "vitest";
import { harnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import {
  fixedAccountAgentUseRefusal,
  harnessAgentUseRefusal,
  type HarnessAgentUseDeps,
  type HarnessAgentUseFacts,
  isPersonsOwnChatTurn,
  pooledAccountsAgentUseRefusal,
} from "./agent-use.js";

const SESSION = "agent:gem:acp:11111111-1111-4111-8111-111111111111";

const fixed = (allowed: boolean): HarnessAgentUseFacts => ({
  kind: "fixed",
  accountWords: "Google Antigravity account",
  computer: "Studio",
  allowed,
});
const pooled = (anyAllowed: boolean): HarnessAgentUseFacts => ({ kind: "pooled", harness: "Claude Code", anyAllowed });

function deps(facts: HarnessAgentUseFacts): HarnessAgentUseDeps & { readFacts: ReturnType<typeof vi.fn> } {
  return { readFacts: vi.fn(async () => facts) };
}

const OFF_SENTENCE =
  "gem runs on the Google Antigravity account on Studio, whose \"Let my agents use it\" switch is off, so only a person's own chat with gem can give it work. Ask the operator: they can switch it on in Accounts, on that account's row.";

/** The person typing in the harness agent's own chat. */
const OWN_CHAT: TurnOrigin = { origin: "operator", passedOn: false };

/** The ways work reaches a harness agent that are not a person's own chat. */
const CASES: Array<{ name: string; origin: TurnOrigin; entry?: Parameters<typeof isPersonsOwnChatTurn>[1] }> = [
  {
    name: "a teammate's send",
    origin: { origin: "operator", passedOn: true },
    entry: { inputProvenance: { kind: "inter_session" } },
  },
  {
    name: "a delegation, a helper's task from its parent",
    origin: { origin: "operator", passedOn: true },
    entry: { inputProvenance: { kind: "inter_session" } },
  },
  {
    name: "a flow's step",
    origin: { origin: "operator", passedOn: true },
    entry: { inputProvenance: { kind: "internal_system" } },
  },
  {
    name: "the operator's own job, bound to the agent's own chat",
    origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-1"] },
  },
  {
    name: "the operator's own job, carried on its message",
    origin: { origin: "operator", passedOn: false },
    entry: { inputProvenance: { kind: "external_user", scheduledJobs: ["job-1"] } },
  },
  {
    name: "a schedule: a timer's callback",
    origin: { origin: "operator", passedOn: false },
    entry: { systemEntries: [{ type: "timer-callback" }] },
  },
  {
    name: "a heartbeat in the agent's chat after the person's turn",
    origin: { origin: "operator", passedOn: false },
    entry: { inputProvenance: { kind: "internal_system" } },
  },
  { name: "an agent's start (no person in it)", origin: { passedOn: true } },
  { name: "a contact", origin: { origin: "contact", passedOn: false } },
];

describe("a person's own chat, read from the origin stamp", () => {
  it("is the operator's message entered in this chat", () => {
    expect(isPersonsOwnChatTurn(OWN_CHAT)).toBe(true);
    expect(isPersonsOwnChatTurn(OWN_CHAT, { inputProvenance: { kind: "external_user" } })).toBe(true);
  });

  it.each(CASES)("is not $name", ({ origin, entry }) => {
    expect(isPersonsOwnChatTurn(origin, entry)).toBe(false);
  });

  it("is not a turn whose origin only its door gave, or whose records would not read", () => {
    expect(isPersonsOwnChatTurn({ ...OWN_CHAT, doorDefault: true })).toBe(false);
    expect(isPersonsOwnChatTurn({ ...OWN_CHAT, unreadable: true })).toBe(false);
    expect(isPersonsOwnChatTurn({ ...OWN_CHAT, sessionRefused: true })).toBe(false);
  });
});

describe("harnessAgentUseRefusal: an account whose switch is off", () => {
  it("lets a person's own chat through, and reads no account for it", async () => {
    const off = deps(fixed(false));
    expect(await harnessAgentUseRefusal({ sessionKey: SESSION, origin: OWN_CHAT }, off)).toBeUndefined();
    expect(off.readFacts).not.toHaveBeenCalled();
  });

  it.each(CASES)("refuses $name while off, and lets it through while on", async ({ origin, entry }) => {
    expect(await harnessAgentUseRefusal({ sessionKey: SESSION, origin, ...entry }, deps(fixed(false)))).toBe(
      OFF_SENTENCE,
    );
    expect(await harnessAgentUseRefusal({ sessionKey: SESSION, origin, ...entry }, deps(fixed(true)))).toBeUndefined();
  });

  it("reads the agent and session context from its session's key", async () => {
    const off = deps(fixed(false));
    await harnessAgentUseRefusal({ sessionKey: SESSION, origin: { passedOn: true } }, off);
    expect(off.readFacts).toHaveBeenCalledWith("gem", { sessionKey: SESSION });
  });

  it("forwards starterSessionKey and projectId to readFacts for a teammate start", async () => {
    const off = deps(pooled(false));
    await harnessAgentUseRefusal(
      {
        agentId: "coder",
        starterSessionKey: "agent:lead:main",
        projectId: "proj-a",
        origin: { passedOn: true },
      },
      off,
    );
    expect(off.readFacts).toHaveBeenCalledWith("coder", {
      starterSessionKey: "agent:lead:main",
      projectId: "proj-a",
    });
  });

  it("refuses when a pooled harness's pool or project pool setting cannot be read", async () => {
    const refusal = await harnessAgentUseRefusal(
      { sessionKey: SESSION, origin: { passedOn: true } },
      deps({ kind: "pooled", harness: "Claude Code", anyAllowed: false, unreadable: true }),
    );
    expect(refusal).toContain("Could not read the account pool or project pool setting");
    expect(refusal).not.toContain("__unreadable__");
  });

  it("says to reset the harness's settings, not to choose pools again, when those are what can't be read", async () => {
    const refusal = await harnessAgentUseRefusal(
      { sessionKey: SESSION, origin: { passedOn: true } },
      deps({
        kind: "pooled",
        harness: "Claude Code",
        anyAllowed: false,
        unreadable: true,
        settingsFault: harnessSettingsFaultWords("claude", "damaged"),
      }),
    );
    expect(refusal).toContain("Claude Code's saved settings are damaged");
    expect(refusal).toContain("The operator can reset these settings on Admin, Harnesses.");
    expect(refusal).not.toContain("choose its pools again");
  });

  it("refuses a pool whose accounts are all off, and lets one with an account on through", async () => {
    expect(await harnessAgentUseRefusal({ agentId: "coder", origin: { passedOn: true } }, deps(pooled(false)))).toBe(
      "coder runs on Claude Code accounts whose \"Let my agents use it\" switches are all off, so only a person's own chat with coder can give it work. Ask the operator: they can switch one on in Accounts, on that account's row.",
    );
    expect(
      await harnessAgentUseRefusal({ agentId: "coder", origin: { passedOn: true } }, deps(pooled(true))),
    ).toBeUndefined();
  });

  it("leaves a harness whose sign-in declares no switch untouched", async () => {
    expect(
      await harnessAgentUseRefusal({ agentId: "coder", origin: { passedOn: true } }, deps({ kind: "untouched" })),
    ).toBeUndefined();
  });

  it("refuses nobody when the agent's facts cannot be read", async () => {
    const broken: HarnessAgentUseDeps = {
      readFacts: async () => {
        throw new Error("store fault");
      },
    };
    expect(await harnessAgentUseRefusal({ agentId: "gem", origin: { passedOn: true } }, broken)).toBeUndefined();
  });
});

describe("the refusals, word for word", () => {
  it("names the agent, the account and the computer", () => {
    expect(
      fixedAccountAgentUseRefusal({ agent: "gem", accountWords: "Google Antigravity account", computer: "Studio" }),
    ).toBe(OFF_SENTENCE);
  });

  it("uses general words instead of computer and home-folder names when locations are redacted", async () => {
    const redacted = fixedAccountAgentUseRefusal({
      agent: "gem",
      accountWords: "Google Antigravity account",
      computer: "Studio",
      home: "work-home",
      redactLocations: true,
    });
    expect(redacted).toContain("on a paired computer");
    expect(redacted).toContain('whose "Let my agents use it" switch is off');
    expect(redacted).not.toContain("Studio");
    expect(redacted).not.toContain("work-home");

    const fromRefusal = await harnessAgentUseRefusal(
      { sessionKey: SESSION, origin: { passedOn: true }, redactLocations: true },
      deps({
        kind: "fixed",
        accountWords: "Google Antigravity account",
        computer: "Studio",
        home: "work-home",
        allowed: false,
      }),
    );
    expect(fromRefusal).toBe(redacted);
  });

  it("names the agent and its harness for a pool", () => {
    expect(pooledAccountsAgentUseRefusal({ agent: "coder", harness: "Codex" })).toBe(
      "coder runs on Codex accounts whose \"Let my agents use it\" switches are all off, so only a person's own chat with coder can give it work. Ask the operator: they can switch one on in Accounts, on that account's row.",
    );
  });
});

describe("a teammate start of a harness agent whose account is off", () => {
  const start = async (allowed: boolean) => {
    const { harnessTeammateStartRefusal } = await import("./start.js");
    return await harnessTeammateStartRefusal(
      { starterKey: "agent:main:main", runId: "run-1", cfg: {}, agentId: "gem" },
      { drives: () => true, mayStartHarness: async () => true, agentUse: deps(fixed(allowed)) },
    );
  };

  it("is refused while off, even from the operator's own turn: a start is the agent's", async () => {
    expect(await start(false)).toEqual({ status: "forbidden", error: `${OFF_SENTENCE} Nothing was started.` });
  });

  it("goes ahead while on", async () => {
    expect(await start(true)).toBeNull();
  });

  it("passes starterSessionKey and resolved projectId to agentUse, and runs who-may-start checks before resolveProject", async () => {
    const { harnessTeammateStartRefusal } = await import("./start.js");
    const readFacts = vi.fn(async () => pooled(true));
    const resolveProject = vi.fn(() => ({ ok: true as const, projectId: "proj-a" }));

    expect(
      await harnessTeammateStartRefusal(
        { starterKey: "agent:lead:main", runId: "run-1", cfg: {}, agentId: "coder", resolveProject },
        { drives: () => true, mayStartHarness: async () => true, agentUse: { readFacts } },
      ),
    ).toBeNull();
    expect(resolveProject).toHaveBeenCalledTimes(1);
    expect(readFacts).toHaveBeenCalledWith("coder", {
      starterSessionKey: "agent:lead:main",
      projectId: "proj-a",
    });

    // Unauthorized caller is refused before resolveProject is ever called.
    resolveProject.mockClear();
    readFacts.mockClear();
    const denied = await harnessTeammateStartRefusal(
      { starterKey: "agent:lead:main", runId: "run-1", cfg: {}, agentId: "coder", resolveProject },
      { drives: () => false, mayStartHarness: async () => true, agentUse: { readFacts } },
    );
    expect(denied).toMatchObject({ status: "forbidden" });
    expect(resolveProject).not.toHaveBeenCalled();
    expect(readFacts).not.toHaveBeenCalled();

    // Project lookup/membership refusal stops before agentUse is called.
    const badProject = await harnessTeammateStartRefusal(
      {
        starterKey: "agent:lead:main",
        runId: "run-1",
        cfg: {},
        agentId: "coder",
        resolveProject: () => ({ ok: false as const, status: "forbidden", error: "not linked" }),
      },
      { drives: () => true, mayStartHarness: async () => true, agentUse: { readFacts } },
    );
    expect(badProject).toEqual({ status: "forbidden", error: "not linked" });
    expect(readFacts).not.toHaveBeenCalled();
  });
});

describe("a restart's resume of a cut-off turn", () => {
  const RESUME = { systemEntries: [{ type: "gateway-restart" }] } as const;
  // A resume continues the cut-off turn: its origin is that turn's, and it is the runtime's own entry.
  const resumed: TurnOrigin = { origin: "operator", passedOn: false };

  it("keeps a person's own chat's verdict, recorded on the row as that turn started", async () => {
    const off = deps(fixed(false));
    expect(
      await harnessAgentUseRefusal({ sessionKey: SESSION, origin: resumed, ...RESUME, resumesOwnChatTurn: true }, off),
    ).toBeUndefined();
    expect(off.readFacts).not.toHaveBeenCalled();
  });

  it("is refused while off when the cut-off turn was not a person's own chat", async () => {
    expect(await harnessAgentUseRefusal({ sessionKey: SESSION, origin: resumed, ...RESUME }, deps(fixed(false)))).toBe(
      OFF_SENTENCE,
    );
  });

  it("never lends the verdict to a turn from outside or one a job started", () => {
    expect(isPersonsOwnChatTurn({ passedOn: true }, { ...RESUME, resumesOwnChatTurn: true })).toBe(false);
    expect(
      isPersonsOwnChatTurn({ ...resumed, scheduledJobs: ["job-1"] }, { ...RESUME, resumesOwnChatTurn: true }),
    ).toBe(false);
  });
});
