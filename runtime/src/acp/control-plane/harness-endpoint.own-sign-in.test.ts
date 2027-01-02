import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  type HarnessEndpointModels,
  harnessSessionGoesThroughEndpoint,
  heldHarnessSessionKey,
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, checkOwnSignInAccount, routeHarnessSession } from "./harness-endpoint.js";
import { type OwnSignInAccountFacts, ownSignInAccountRefusal } from "./own-sign-in-account.js";

/**
 * The one waiver of "every harness talks only to Arc's endpoint" (Frank, 26 Nov 2026): Antigravity CLI runs on the
 * person's own Google sign-in, only on the paired computer its agent's row names, never routed and never given an
 * endpoint key. Without a computer it is refused; every other harness keeps the endpoint rule, a computer or not.
 */

const cfg = {} as PlayerOneConfig;
const SESSION = "agent:agy-code:acp:33333333-3333-4333-8333-333333333333";
const MACHINE = "studio-mac";

const SERVED: HarnessEndpointModels = {
  main: "gemini-3-pro",
  provider: "google",
  served: [{ id: "gemini-3-pro", names: {} }],
};

function deps() {
  return {
    routingAccount: vi.fn(async (): Promise<"routes" | "no-model" | "no-account"> => "routes"),
    wasRouted: vi.fn(async () => true),
    servedModels: vi.fn(async (): Promise<HarnessEndpointModels> => SERVED),
    ensureKey: vi.fn(async () => true),
    endKey: vi.fn(async () => {}),
  } satisfies HarnessEndpointDeps;
}

/** A backend that routes nothing (Arc's client routes no harness without an endpoint), or every harness. */
const noRoute = { routesThroughEndpoint: () => false } as unknown as AcpRuntime;
const routesAll = { routesThroughEndpoint: () => true } as unknown as AcpRuntime;

const route = (
  d: HarnessEndpointDeps,
  over: {
    agent: string;
    machine?: string;
    starting?: boolean;
    forOperator?: boolean;
    pinnedModel?: string;
    runtime?: AcpRuntime;
  },
) =>
  routeHarnessSession({
    cfg,
    sessionKey: SESSION,
    agent: over.agent,
    runtime: over.runtime ?? noRoute,
    deps: d,
    starting: over.starting ?? true,
    ...(over.forOperator !== undefined ? { forOperator: over.forOperator } : {}),
    ...(over.machine !== undefined ? { machine: over.machine } : {}),
    ...(over.pinnedModel !== undefined ? { pinnedModel: over.pinnedModel } : {}),
  });

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("Antigravity CLI on its own sign-in", () => {
  it.each([true, false])(
    "is refused with no paired computer, at a start and at a turn (starting %s)",
    async (starting) => {
      const d = deps();
      const error: unknown = await route(d, { agent: "antigravity", starting }).catch((thrown: unknown) => thrown);
      const message = error instanceof Error ? error.message : "";
      expect(message).toMatch(/^Antigravity CLI runs only on the paired computer where its own sign-in was made/u);
      expect(message).not.toMatch(/Arc's endpoint/u);
      expect(d.ensureKey).not.toHaveBeenCalled();
      expect(d.routingAccount).not.toHaveBeenCalled();
      expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    },
  );

  it.each([true, false])("is refused while its provider is switched off (starting %s)", async (starting) => {
    const refusal = 'Provider "google-antigravity" is switched off. Re-enable it under Admin → Accounts to use it.';
    const off = { ...deps(), ownSignInProviderOff: vi.fn(async (): Promise<string | undefined> => refusal) };
    await expect(route(off, { agent: "antigravity", machine: MACHINE, starting })).rejects.toThrow(refusal);
    off.ownSignInProviderOff.mockResolvedValue(undefined);
    expect(await route(off, { agent: "antigravity", machine: MACHINE, starting })).toBe(false);
  });

  it("is refused for a blank computer name, as for none", async () => {
    await expect(route(deps(), { agent: " Antigravity ", machine: "   " })).rejects.toThrow(/paired computer/u);
  });

  it("starts unrouted on the computer its agent names, even where the backend routes nothing", async () => {
    const d = deps();
    expect(await route(d, { agent: "antigravity", machine: MACHINE })).toBe(false);
    expect(await route(d, { agent: "antigravity", machine: MACHINE, starting: false })).toBe(false);
  });

  it("is never routed, never asks for an account or models, and never makes an endpoint key", async () => {
    const d = deps();
    // A backend that would route it, and a gateway that remembers routing this session: neither routes it.
    expect(await route(d, { agent: "antigravity", machine: MACHINE, runtime: routesAll, starting: false })).toBe(false);
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(d.routingAccount).not.toHaveBeenCalled();
    expect(d.servedModels).not.toHaveBeenCalled();
    expect(d.wasRouted).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    expect(heldHarnessSessionKey(SESSION)).toBeUndefined();
  });

  it("ends any endpoint key left on its session, so none reaches its process", async () => {
    holdHarnessSessionKey({
      keyId: "ak_stray",
      sessionKey: SESSION,
      harness: "antigravity",
      access: { token: "ek_stray", endpoints: { openai: "http://127.0.0.1:1/proxy/openai/v1" } }, // secret-scan-ok: a test fixture
    });
    const d = deps();
    await route(d, { agent: "antigravity", machine: MACHINE });
    expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
  });
});

describe("every other harness keeps the endpoint rule", () => {
  it.each(["claude", "codex", "kimi", "opencode", "copilot"])(
    "%s with a paired computer set is still refused when it cannot go through Arc's endpoint",
    async (agent) => {
      const d = deps();
      await expect(route(d, { agent, machine: MACHINE })).rejects.toThrow(/runs only through Arc's endpoint/u);
      expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    },
  );

  it("copilot with a paired computer set still goes through the endpoint with a key of its own", async () => {
    const d = deps();
    expect(await route(d, { agent: "copilot", machine: MACHINE, runtime: routesAll })).toBe(true);
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "copilot", models: SERVED });
  });
});

describe("the account of the sign-in on the agent's computer, at a session's start", () => {
  const NOW = Date.parse("2026-11-26T22:00:00Z");
  const PROFILE = "google-antigravity:node-1";

  function withAccount(account: OwnSignInAccountFacts["account"], more: Partial<OwnSignInAccountFacts> = {}) {
    const ownSignInAccount = vi.fn(
      async (): Promise<OwnSignInAccountFacts> => ({
        profileId: PROFILE,
        accountWords: "Google Antigravity account",
        computerName: MACHINE,
        ...(account ? { account } : {}),
        ...more,
      }),
    );
    return { ...deps(), ownSignInAccount, now: () => NOW } satisfies HarnessEndpointDeps;
  }

  const ok = { status: "signed-in", parked: false } as const;

  it("starts when that computer has no account yet, so its first read can create it", async () => {
    const d = withAccount(undefined);
    expect(await route(d, { agent: "antigravity", machine: MACHINE })).toBe(false);
    expect(d.ownSignInAccount).toHaveBeenCalledWith({ harness: "antigravity", machine: MACHINE, now: NOW });
  });

  it("starts on a signed-in account, and on one Google asks to verify (the turn says so itself)", async () => {
    expect(await route(withAccount(ok), { agent: "antigravity", machine: MACHINE })).toBe(false);
    expect(
      await route(withAccount({ ...ok, status: "needs-verifying" }), { agent: "antigravity", machine: MACHINE }),
    ).toBe(false);
  });

  it.each([
    ["parked", { ...ok, parked: true }, /is turned off on Accounts & Pools\. Turn it back on there/u],
    [
      "expired",
      { ...ok, status: "expired" as const },
      /the sign-in on studio-mac has expired\. On Accounts & Pools, press Sign in again beside it\.$/u,
    ],
    [
      "resting",
      { ...ok, restingUntil: Date.parse("2026-11-27T03:00:00Z") },
      /is at its limit until 2026-11-27T03:00:00\.000Z, as Accounts & Pools shows\. It can run again after that time\.$/u,
    ],
  ])("refuses an account that is %s, saying where to fix it", async (_what, account, sentence) => {
    const error: unknown = await route(withAccount(account), { agent: "antigravity", machine: MACHINE }).catch(
      (thrown: unknown) => thrown,
    );
    const message = error instanceof Error ? error.message : "";
    expect(message).toMatch(/^Antigravity CLI was not started: /u);
    expect(message).toContain(` on ${MACHINE} `);
    expect(message).not.toContain(PROFILE);
    expect(error).toMatchObject({ code: "ACP_SESSION_INIT_FAILED", knownRefusal: true });
    expect(message).toMatch(sentence);
  });

  it.each([
    ["with an account", ok],
    ["with none in Arc", undefined],
  ])("refuses a sign-in taken out of the list, %s, saying how to put it back", async (_what, account) => {
    const d = withAccount(account, { takenOut: true });
    await expect(route(d, { agent: "antigravity", machine: MACHINE })).rejects.toThrow(
      /was taken out of Antigravity CLI's account list \(Admin, Harnesses\)\. To use it, ask your assistant to put it back/u,
    );
  });

  it("a rest that has ended refuses nothing", async () => {
    const d = withAccount({ ...ok, restingUntil: NOW - 1 });
    expect(await route(d, { agent: "antigravity", machine: MACHINE })).toBe(false);
  });

  it("looks only at a start, and an account that cannot be read refuses nothing", async () => {
    const d = withAccount({ ...ok, parked: true });
    expect(await route(d, { agent: "antigravity", machine: MACHINE, starting: false })).toBe(false);
    expect(d.ownSignInAccount).not.toHaveBeenCalled();
    d.ownSignInAccount.mockRejectedValueOnce(new Error("store busy"));
    expect(await route(d, { agent: "antigravity", machine: MACHINE })).toBe(false);
  });

  it("never moves to another computer's account when this one rests (Google allows no rotation between accounts)", async () => {
    const accounts: Record<string, OwnSignInAccountFacts> = {
      [MACHINE]: {
        profileId: PROFILE,
        accountWords: "Google Antigravity account",
        computerName: MACHINE,
        account: { ...ok, restingUntil: NOW + 60_000 },
      },
      "other-pc": {
        profileId: "google-antigravity:node-2",
        accountWords: "Google Antigravity account",
        computerName: "other-pc",
        account: ok,
      },
    };
    const ownSignInAccount = vi.fn(async ({ machine }: { machine: string }) => accounts[machine]);
    const d = { ...deps(), ownSignInAccount, now: () => NOW } satisfies HarnessEndpointDeps;
    await expect(route(d, { agent: "antigravity", machine: MACHINE })).rejects.toThrow(/at its limit/u);
    expect(ownSignInAccount).toHaveBeenCalledTimes(1);
    expect(ownSignInAccount).toHaveBeenCalledWith(expect.objectContaining({ machine: MACHINE }));
    expect(d.routingAccount).not.toHaveBeenCalled();
  });

  it("is never asked for any other harness", async () => {
    const d = withAccount({ ...ok, parked: true });
    expect(await route(d, { agent: "kimi", machine: MACHINE, runtime: routesAll })).toBe(true);
    expect(d.ownSignInAccount).not.toHaveBeenCalled();
  });
});

describe("an account pool that doesn't allow the harness", () => {
  const disallowed = () =>
    ({
      ...deps(),
      poolAllowed: async () => ({
        ok: false as const,
        code: "pool_harness_not_allowed" as const,
        error: 'Account pool "Shop" does not allow Antigravity CLI (it allows Codex). Nothing was started.',
        fix: "Update the pool's Allowed harnesses setting or choose another pool.",
      }),
    }) satisfies HarnessEndpointDeps;

  it("is a refusal Arc understands, and says how to lift it for the operator", async () => {
    const expected = {
      message:
        'Account pool "Shop" does not allow Antigravity CLI (it allows Codex). Nothing was started. ' +
        "Update the pool's Allowed harnesses setting or choose another pool.",
      knownRefusal: true,
    };
    await expect(
      route(disallowed(), { agent: "antigravity", machine: MACHINE, forOperator: true }),
    ).rejects.toMatchObject(expected);
    await expect(
      route(
        { ...disallowed(), turnIsOperator: () => true },
        { agent: "antigravity", machine: MACHINE, starting: false },
      ),
    ).rejects.toMatchObject(expected);
  });

  it("omits the settings fix when the start or turn is not the operator's", async () => {
    const expected = {
      message: 'Account pool "Shop" does not allow Antigravity CLI (it allows Codex). Nothing was started.',
      knownRefusal: true,
    };
    for (const forOperator of [false, undefined] as const) {
      await expect(
        route(disallowed(), {
          agent: "antigravity",
          machine: MACHINE,
          ...(forOperator !== undefined ? { forOperator } : {}),
        }),
      ).rejects.toMatchObject(expected);
    }
    await expect(
      route(
        { ...disallowed(), turnIsOperator: () => false },
        { agent: "antigravity", machine: MACHINE, starting: false },
      ),
    ).rejects.toMatchObject(expected);
  });
});

describe("the refusal sentence", () => {
  it("names a sign-in among several on the operator's own turn only", () => {
    const facts: OwnSignInAccountFacts = {
      profileId: "google-antigravity:node-1~workshop",
      accountWords: "Google Antigravity account",
      expiredRefusalPrefix: "the Google sign-in of",
      computerName: "work-pc (~/workshop)",
      namedSignIn: '"Workshop" on work-pc',
      account: { status: "expired", parked: false },
    };
    const refusal = (forOperator: boolean) =>
      ownSignInAccountRefusal({ harness: "Antigravity CLI", facts, now: 0, forOperator });
    const said = (which: string) =>
      `Antigravity CLI was not started: the Google sign-in ${which} has expired. On Accounts & Pools, press Sign in again beside it.`;
    expect(refusal(true)).toBe(said('"Workshop" on work-pc'));
    expect(refusal(false)).toBe(said("on work-pc (~/workshop)"));

    const held = { message: "held on work-pc (~/workshop)", namedMessage: 'held of "Workshop" on work-pc' };
    const heldFor = (forOperator: boolean) =>
      ownSignInAccountRefusal({
        harness: "Antigravity CLI",
        facts: { ...facts, account: undefined, quotaHold: held },
        now: 0,
        forOperator,
      });
    expect(heldFor(true)).toBe(held.namedMessage);
    expect(heldFor(false)).toBe(held.message);
  });

  it("is none with no account", () => {
    expect(
      ownSignInAccountRefusal({
        harness: "Antigravity CLI",
        facts: {
          profileId: "p",
          accountWords: "Google Antigravity account",
          computerName: "c",
        },
        now: 0,
      }),
    ).toBeUndefined();
  });

  it("holds a new start with the quotaHold message even before an account row exists, and prefers reactive restingUntil", () => {
    const now = Date.parse("2026-12-14T22:00:00Z");
    const holdMsg =
      "Antigravity CLI was not started: Gemini 5-hour quota is at 8% on studio-pc; new coders wait until then.";
    expect(
      ownSignInAccountRefusal({
        harness: "Antigravity CLI",
        facts: {
          profileId: "google-antigravity:node-1",
          accountWords: "Google Antigravity account",
          computerName: "studio-pc",
          quotaHold: { message: holdMsg },
        },
        now,
      }),
    ).toBe(holdMsg);

    expect(
      ownSignInAccountRefusal({
        harness: "Antigravity CLI",
        facts: {
          profileId: "google-antigravity:node-1",
          accountWords: "Google Antigravity account",
          computerName: "studio-pc",
          account: { status: "signed-in", parked: false, restingUntil: now + 60_000 },
          quotaHold: { message: holdMsg },
        },
        now,
      }),
    ).toMatch(/at its limit until/u);
  });

  it("passes pinnedModel into ownSignInAccount on new starts and never holds non-starting turns", async () => {
    const now = Date.parse("2026-12-14T22:00:00Z");
    const holdMsg =
      "Antigravity CLI was not started: Gemini 5-hour quota is at 7% on studio-pc; new coders wait until then.";
    const ownSignInAccount = vi.fn(async () => ({
      profileId: "google-antigravity:node-1",
      accountWords: "Google Antigravity account",
      computerName: MACHINE,
      account: { status: "signed-in" as const, parked: false },
      quotaHold: { message: holdMsg },
    }));
    const d = { ...deps(), ownSignInAccount, now: () => now } satisfies HarnessEndpointDeps;
    await expect(
      route(d, { agent: "antigravity", machine: MACHINE, pinnedModel: "antigravity/gemini-4-neon" }),
    ).rejects.toThrow(holdMsg);
    expect(ownSignInAccount).toHaveBeenCalledWith({
      harness: "antigravity",
      machine: MACHINE,
      now,
      pinnedModel: "antigravity/gemini-4-neon",
    });

    ownSignInAccount.mockClear();
    expect(await route(d, { agent: "antigravity", machine: MACHINE, starting: false })).toBe(false);
    expect(ownSignInAccount).not.toHaveBeenCalled();
  });
});

describe("own-sign-in refusal failoverReason classification", () => {
  const now = Date.parse("2026-12-29T12:00:00Z");

  function baseFacts(overrides: Partial<OwnSignInAccountFacts> = {}): OwnSignInAccountFacts {
    return {
      profileId: "google-antigravity:node-1",
      accountWords: "Google Antigravity account",
      computerName: MACHINE,
      ...overrides,
    };
  }

  function refusalReason(
    over: Omit<Parameters<typeof ownSignInAccountRefusal>[0], "harness" | "now" | "onFailoverReason">,
  ): { message: string | undefined; failoverReason: string | undefined } {
    let failoverReason: string | undefined;
    const message = ownSignInAccountRefusal({
      harness: "Antigravity CLI",
      now,
      ...over,
      onFailoverReason: (reason) => {
        failoverReason = reason;
      },
    });
    return { message, failoverReason };
  }

  it("leaves failoverReason unset on permanent resume-identity refusals even when the replacement account is parked or expired", async () => {
    const firstEmail = ["first", "example.invalid"].join("@");
    const otherEmail = ["other", "example.invalid"].join("@");
    const mismatchParked = baseFacts({
      account: { status: "signed-in", parked: true, expectedEmail: otherEmail },
    });
    const mismatchExpired = baseFacts({
      account: { status: "expired", parked: false, expectedEmail: otherEmail },
    });
    const movedParked = baseFacts({
      account: { status: "signed-in", parked: true, movedAt: now - 1_000 },
    });

    for (const [facts, extra] of [
      [mismatchParked, { startedAs: firstEmail }],
      [mismatchExpired, { startedAs: firstEmail }],
      [movedParked, { chat: { startedAt: now - 60_000 } }],
    ] as const) {
      const details = refusalReason({ facts, resuming: true, ...extra });
      expect(details.message).toMatch(/start a new session/u);
      expect(details.failoverReason).toBeUndefined();

      let caught: unknown;
      try {
        await checkOwnSignInAccount({
          cfg,
          sessionKey: SESSION,
          agent: "antigravity",
          machine: MACHINE,
          ...extra,
          deps: {
            ...deps(),
            ownSignInAccount: async () => facts,
            now: () => now,
          },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ code: "ACP_SESSION_INIT_FAILED", knownRefusal: true });
      expect((caught as { failoverReason?: unknown }).failoverReason).toBeUndefined();
    }
  });

  it("preserves branch precedence and failoverReason for takenOut, signInUnread, parked, expired, resting and quotaHold", () => {
    expect(refusalReason({ facts: baseFacts({ takenOut: true, signInUnread: true }) }).failoverReason).toBe(
      "no_usable_account",
    );
    expect(refusalReason({ facts: baseFacts({ signInUnread: true }) }).failoverReason).toBe("unknown");
    expect(
      refusalReason({ facts: baseFacts({ account: { status: "signed-in", parked: true } }), resuming: true })
        .failoverReason,
    ).toBe("no_usable_account");
    expect(
      refusalReason({ facts: baseFacts({ account: { status: "expired", parked: false } }), resuming: true })
        .failoverReason,
    ).toBe("auth");
    expect(
      refusalReason({
        facts: baseFacts({ account: { status: "signed-in", parked: false, restingUntil: now + 60_000 } }),
      }).failoverReason,
    ).toBe("rate_limit");
    expect(refusalReason({ facts: baseFacts({ quotaHold: { message: "quota low" } }) }).failoverReason).toBe(
      "rate_limit",
    );
  });
});
