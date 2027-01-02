import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
import { harnessSettingsFaultWords } from "../../gateway/harness-pool/settings-fault.js";
import {
  type HarnessEndpointModels,
  harnessSessionGoesThroughEndpoint,
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
  takeHeldHarnessSessionKey,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";

/**
 * The rule that routes a harness session through Arc's endpoint (`harness-endpoint.ts`): every harness session goes
 * through Arc, on the accounts of its harness's own list and the models of its routing profile, or it does not start,
 * saying why (Frank, 22 Nov 2026: no harness keeps its own keys). The route is decided as the session starts, and what
 * it started on (its profile, model, surface and order) is kept for its life.
 */

const cfg = {} as PlayerOneConfig;
const SESSION = "agent:claude:acp:22222222-2222-4222-8222-222222222222";

const SERVED: HarnessEndpointModels = {
  main: "claude-opus-5-5",
  provider: "anthropic",
  profile: "claude-code",
  served: [{ id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" } }],
};

function deps(
  over: {
    plan?: boolean | "no-model" | "only-when-picked" | Error;
    wasRouted?: boolean;
    ensured?: boolean;
    models?: HarnessEndpointModels;
  } = {},
) {
  return {
    routingAccount: vi.fn(async (): Promise<HarnessRoutingAccount> => {
      if (over.plan instanceof Error) {
        throw over.plan;
      }
      const plan = over.plan ?? true;
      return plan === true ? "routes" : plan === false ? "no-account" : plan;
    }),
    wasRouted: vi.fn(async () => over.wasRouted ?? false),
    servedModels: vi.fn(async (): Promise<HarnessEndpointModels> => over.models ?? SERVED),
    ensureKey: vi.fn(async () => over.ensured ?? true),
    endKey: vi.fn(async () => {}),
  } satisfies HarnessEndpointDeps;
}

function runtime(routes?: (agent: string) => boolean): AcpRuntime {
  return (routes ? { routesThroughEndpoint: ({ agent }: { agent: string }) => routes(agent) } : {}) as AcpRuntime;
}

const routing = runtime(() => true);
const start = (
  d: HarnessEndpointDeps,
  over: { pinnedModel?: string; routingProfile?: string; agent?: string; forOperator?: boolean } = {},
) =>
  routeHarnessSession({
    cfg,
    sessionKey: SESSION,
    agent: over.agent ?? "claude",
    runtime: routing,
    deps: d,
    starting: true,
    ...(over.forOperator !== undefined ? { forOperator: over.forOperator } : {}),
    ...(over.pinnedModel ? { pinnedModel: over.pinnedModel } : {}),
    ...(over.routingProfile ? { routingProfile: over.routingProfile } : {}),
  });
const turn = (d: HarnessEndpointDeps, over: { routingProfile?: string } = {}) =>
  routeHarnessSession({
    cfg,
    sessionKey: SESSION,
    agent: "claude",
    runtime: routing,
    deps: d,
    ...(over.routingProfile ? { routingProfile: over.routingProfile } : {}),
  });

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("a harness session's start", () => {
  it("is refused with what to reset when its harness's stored settings are damaged, not with a pool setting", async () => {
    const settingsFault = harnessSettingsFaultWords("claude", "damaged");
    const d = {
      ...deps(),
      poolAllowed: async () => ({
        ok: false as const,
        code: "pool_unreadable" as const,
        error: `${settingsFault.why}. ${settingsFault.fix} Nothing was started.`,
        settingsFault,
      }),
    };
    await expect(start(d)).rejects.toThrow(
      "Claude Code runs only through Arc's endpoint, and Claude Code's saved settings are damaged, so it was not started. The operator can reset these settings on Admin, Harnesses.",
    );
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("goes through Arc when its harness's list holds an account for its profile's models", async () => {
    const d = deps();
    expect(await start(d, { agent: "Claude" })).toBe(true);
    expect(d.routingAccount).toHaveBeenCalledWith({ harness: "claude", cfg, sessionKey: SESSION });
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude", models: SERVED });
  });

  it("reads its agent's routing profile and its own pin, for the route and for the models", async () => {
    const d = deps();
    await start(d, { routingProfile: "gpt-coding", pinnedModel: "openai-codex/gpt-6.2-sol" });
    const asked = {
      harness: "claude",
      cfg,
      pinned: "openai-codex/gpt-6.2-sol",
      profile: "gpt-coding",
      sessionKey: SESSION,
    };
    expect(d.routingAccount).toHaveBeenCalledWith(asked);
    expect(d.servedModels).toHaveBeenCalledWith(asked);
  });

  it.each([
    ["is reported", async () => ({ ok: false as const, code: "pool_unreadable" as const, error: "unread" })],
    ["throws", () => Promise.reject(new Error("db"))],
  ])("is refused, saying how to repair the account pools, when reading them %s", async (_label, poolAllowed) => {
    const d = { ...deps(), poolAllowed };
    const refusal = await start(d).catch((error: unknown) => String(error));
    expect(refusal).toContain("choose its pools again under Account pools and save");
    expect(refusal).not.toContain("Allowed harnesses");
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("is refused, naming the list, when no account in it serves its models, and makes no key", async () => {
    const d = { ...deps({ plan: false }), payer: async () => ({ listOf: "claude" }) };
    const refused = start(d);
    await expect(refused).rejects.toThrow(/no account in Claude Code's account list can serve/u);
    await expect(refused).rejects.toThrow(
      "Ask your main assistant to add one to that list, switch Chat on for one there, or choose another model",
    );
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
  });

  it("is refused, naming the account pool, when a pool pays for it", async () => {
    for (const plan of [false, "only-when-picked"] as const) {
      const refused = start({ ...deps({ plan }), payer: async () => ({ pool: "Default Pool" }) });
      await expect(refused).rejects.toThrow(/in account pool "Default Pool"/u);
      await expect(refused).rejects.not.toThrow(/account list/u);
      if (plan === false) {
        await expect(refused).rejects.toThrow("Add one there, switch Chat on for one there, or choose another model");
      }
    }
  });

  it.each([
    ["is not known", async () => undefined],
    ["can't be read", () => Promise.reject(new Error("db"))],
  ])("is refused, naming no pool or list and adding to none, when what pays %s", async (_label, payer) => {
    const refused = start({ ...deps({ plan: false }), payer });
    await expect(refused).rejects.toThrow(
      "no account that pays for this chat can serve its models now, so it was not started. Try again in a moment, or choose another model or routing profile in the agent's settings.",
    );
    const kept = start({ ...deps({ plan: "only-when-picked" }), payer });
    await expect(kept).rejects.toThrow(/the account that can serve its models is used only when picked/u);
    for (const said of [refused, kept]) {
      await expect(said).rejects.not.toThrow(/account list|account pool|to that list/u);
    }
  });

  it("is refused, naming the list of the agent's own harness and how to pick a pool, when it runs on another", async () => {
    const refused = start({ ...deps({ plan: false }), payer: async () => ({ listOf: "antigravity" }) });
    await expect(refused).rejects.toThrow(/Antigravity CLI's account list or among Claude Code's own sign-ins/u);
    await expect(refused).rejects.toThrow(/choose Arc under Run on, pick a pool/u);
    await expect(refused).rejects.not.toThrow(/Add one there/u);
  });

  it("is refused, saying the account is used only when picked and where to switch it on, when that is why", async () => {
    const d = deps({ plan: "only-when-picked" });
    await expect(start(d)).rejects.toThrow(/is used only when picked.*Switch Chat on for that account/su);
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("is refused, saying to choose a model or profile, when it has no model and its harness brings none", async () => {
    await expect(start(deps({ plan: "no-model" }), { agent: "opencode" })).rejects.toThrow(/Choose a model/u);
  });

  it("is refused when the endpoint does not serve its model, and says which wire cannot reach one off its family", async () => {
    await expect(start(deps({ models: { served: [] } }), { pinnedModel: "anthropic/claude-opus-5-5" })).rejects.toThrow(
      /does not serve anthropic\/claude-opus-5-5/u,
    );
    await expect(
      start(deps({ models: { served: [], offWire: "openai-codex/gpt-6.2-sol" } }), { agent: "claude" }),
    ).rejects.toThrow(/Claude Code speaks a wire that can reach openai-codex\/gpt-6\.2-sol through no surface/u);
  });

  it("shows only the bare model name in start refusals while passing the full pinned ref to routing and model reads", async () => {
    const pinnedModel = "anthropic/claude-opus-5-5@anthropic:kept";

    const noAccount = deps({ plan: false });
    const noAccountErr = await start(noAccount, { pinnedModel }).catch((err: unknown) => err);
    expect(noAccountErr).toBeInstanceOf(Error);
    expect((noAccountErr as Error).message).toContain("can serve anthropic/claude-opus-5-5 now");
    expect((noAccountErr as Error).message).not.toContain("@anthropic:kept");
    expect(noAccount.routingAccount).toHaveBeenCalledWith(expect.objectContaining({ pinned: pinnedModel }));

    const onlyPicked = deps({ plan: "only-when-picked" });
    const onlyPickedErr = await start(onlyPicked, { pinnedModel }).catch((err: unknown) => err);
    expect(onlyPickedErr).toBeInstanceOf(Error);
    expect((onlyPickedErr as Error).message).toContain("can serve anthropic/claude-opus-5-5 is used only when picked");
    expect((onlyPickedErr as Error).message).not.toContain("@anthropic:kept");

    const unserved = deps({ models: { served: [] } });
    const unservedErr = await start(unserved, { pinnedModel }).catch((err: unknown) => err);
    expect(unservedErr).toBeInstanceOf(Error);
    expect((unservedErr as Error).message).toContain("does not serve anthropic/claude-opus-5-5");
    expect((unservedErr as Error).message).not.toContain("@anthropic:kept");
    expect(unserved.servedModels).toHaveBeenCalledWith(expect.objectContaining({ pinned: pinnedModel }));
  });

  // When no model was chosen and the endpoint serves none it may start on (all unserved, or no account on its provider
  // is switched on; `served-models.ts`), the start is refused, saying to choose one.
  it("is refused, saying to choose a model, when it has no model and the endpoint gives it none to start on", async () => {
    await expect(start(deps({ models: { served: [] } }), { agent: "copilot" })).rejects.toThrow(
      /serves none of the models it may start on.*Choose a model/su,
    );
  });

  it("is refused, saying the profile has no entry for its harness, when every entry is written for another", async () => {
    const refused = start(deps({ models: { served: [], onlyForOtherHarnesses: true } }), { routingProfile: "mixed" });
    await expect(refused).rejects.toThrow(/none for Claude Code.*Add an entry for Claude Code to that profile/su);
    await expect(refused).rejects.not.toThrow(/serves none of the models/u);
  });

  it("is refused, naming the entry and the fix, for the operator when the account its routing entry names can't be used", async () => {
    const d = deps({ models: { provider: "anthropic", served: [], stoppedAtEntry: "anthropic/claude-opus-5-5" } });
    const refused = start(d, { forOperator: true });
    await expect(refused).rejects.toThrow(
      "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now",
    );
    await expect(refused).rejects.toThrow("or take the account out of the entry");
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("is refused for the entry, not the list, for the operator when no account serves it because of the one the entry names", async () => {
    const models = { served: [], stoppedAtEntry: "anthropic/claude-opus-5-5", stoppedBecause: "is signed out" };
    await expect(start(deps({ plan: false, models }), { forOperator: true })).rejects.toThrow(
      "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now: it is signed out",
    );
  });

  it("uses the short entry refusal without reason or settings text when the start is not for the operator or its sender is unknown", async () => {
    const models = {
      served: [],
      stoppedAtEntry: "anthropic/claude-opus-5-5@anthropic:kept",
      stoppedBecause: "is signed out",
    };
    for (const plan of [false, true] as const) {
      for (const forOperator of [false, undefined] as const) {
        const d = deps({ plan, models });
        const err = await start(d, forOperator !== undefined ? { forOperator } : {}).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).toContain(
          "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now, so it was not started. Ask the operator.",
        );
        expect(message).not.toContain("@anthropic:kept");
        expect(message).not.toContain("is signed out");
        expect(message).not.toContain("Admin, Accounts");
        expect(message).not.toContain("take the account out of the entry");
      }
    }

    const opErr = await start(deps({ plan: false, models }), { forOperator: true }).catch((e: unknown) => e);
    expect(opErr).toBeInstanceOf(Error);
    const opMessage = (opErr as Error).message;
    expect(opMessage).toContain(
      "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now: it is signed out",
    );
    expect(opMessage).toContain("Make that account usable on Admin, Accounts & Pools and in the chat's account pool");
    expect(opMessage).not.toContain("@anthropic:kept");
  });

  it("is refused when its backend cannot point it at Arc's endpoint, and reads no accounts", async () => {
    const d = deps();
    await expect(
      routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: runtime(), deps: d, starting: true }),
    ).rejects.toThrow(/cannot point it at Arc's endpoint/u);
    expect(d.routingAccount).not.toHaveBeenCalled();
  });

  it("is refused when its accounts cannot be read just now, never ending a key it holds", async () => {
    const failing = deps({ plan: new Error("store busy") });
    await expect(start(failing)).rejects.toThrow(/could not be read just now/u);
    failing.endKey.mockClear();
    holdHarnessSessionKey({
      keyId: "ak_held",
      sessionKey: SESSION,
      harness: "claude",
      access: { token: "ek_held", endpoints: {} }, // secret-scan-ok: a test fixture
    });
    expect(await start(failing)).toBe(true);
    expect(failing.endKey).not.toHaveBeenCalled();
  });

  it("is routed when Arc can serve it and its key cannot be made yet: the key comes with its first turn", async () => {
    expect(await start(deps({ ensured: false }))).toBe(true);
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
  });

  it("leaves an ACP agent no harness Arc defines on no route, and refuses nothing", async () => {
    const d = deps();
    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: "agent:other:acp:1",
        agent: "some-other-agent",
        runtime: runtime((agent) => agent === "claude"),
        deps: d,
        starting: true,
      }),
    ).toBe(false);
    expect(d.routingAccount).not.toHaveBeenCalled();
  });
});

describe("a routed session's later turns", () => {
  it("stay routed whatever the accounts say now", async () => {
    const d = deps({ plan: false, wasRouted: true });
    expect(await turn(d)).toBe(true);
    expect(d.routingAccount).not.toHaveBeenCalled();
  });

  // Review of lane W, finding 4: its process was spawned with its start's profile in its address and its model in its
  // settings, so a later turn reads its models through that profile and keeps that model, surface and order.
  it("keep the profile, model, level, surface and order it started on, with the served list read now", async () => {
    const bound: HarnessEndpointModels = {
      main: "gpt-6.2-sol",
      provider: "openai-codex",
      thinking: "high",
      profile: "gpt-coding",
      surface: "anthropic-any",
      chain: ["openai-codex/gpt-6.2-sol", "anthropic/claude-opus-5-5"],
      served: [],
    };
    holdHarnessSessionKey({
      keyId: "ak_bound",
      sessionKey: SESSION,
      harness: "claude",
      access: { token: "ek_bound", endpoints: {}, models: bound }, // secret-scan-ok: a test fixture
    });
    const fresh: HarnessEndpointModels = {
      main: "claude-opus-5-5",
      provider: "anthropic",
      thinking: "low",
      profile: "claude-code",
      served: [{ id: "gpt-6.2-sol", names: {} }],
    };
    const d = deps({ wasRouted: true, models: fresh });
    expect(await turn(d, { routingProfile: "claude-code" })).toBe(true);
    expect(d.servedModels).toHaveBeenCalledWith({
      harness: "claude",
      cfg,
      profile: "gpt-coding",
      sessionKey: SESSION,
    });
    expect(d.ensureKey).toHaveBeenCalledWith({
      sessionKey: SESSION,
      harness: "claude",
      models: { ...bound, served: fresh.served },
    });
  });

  it("keep the entry its start left at a limit, and take none from a later read", async () => {
    const hold = (models: HarnessEndpointModels) =>
      holdHarnessSessionKey({
        keyId: "ak_left",
        sessionKey: SESSION,
        harness: "claude",
        access: { token: "ek_left", endpoints: {}, models }, // secret-scan-ok: a test fixture
      });
    const left = { model: "openai-codex/gpt-6.2-sol", profileId: "openai-codex:work" };
    hold({ ...SERVED, leftAtLimit: left });
    const kept = deps({ wasRouted: true });
    await turn(kept);
    expect(kept.ensureKey).toHaveBeenCalledWith(
      expect.objectContaining({ models: expect.objectContaining({ leftAtLimit: left }) }),
    );
    hold(SERVED);
    const later = deps({ wasRouted: true, models: { ...SERVED, leftAtLimit: left, stoppedAtEntry: left.model } });
    await turn(later);
    expect(later.ensureKey).toHaveBeenCalledWith(expect.objectContaining({ models: SERVED }));
  });

  it("keep the account their entry names when that entry is gone, and follow an edit of it", async () => {
    const entry = { model: "anthropic/claude-opus-5-5", profileId: "anthropic:work" };
    const after = async (entryAccounts: HarnessEndpointModels["entryAccounts"], pinnedModel?: string) => {
      holdHarnessSessionKey({
        keyId: "ak_entry",
        sessionKey: SESSION,
        harness: "claude",
        access: { token: "ek_entry", endpoints: {}, models: { ...SERVED, entryAccounts: [entry] } }, // secret-scan-ok: a test fixture
      });
      const d = deps({ wasRouted: true, models: { ...SERVED, ...(entryAccounts ? { entryAccounts } : {}) } });
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        ...(pinnedModel ? { pinnedModel } : {}),
      });
      const [made] = d.ensureKey.mock.calls.at(-1) as unknown as [{ models: HarnessEndpointModels }];
      return made.models.entryAccounts;
    };
    expect(await after([{ model: "openai-codex/gpt-6.2-sol" }])).toEqual([entry]);
    expect(await after(undefined)).toEqual([entry]);
    expect(await after([{ model: entry.model }])).toEqual([{ model: entry.model }]);
    // Its account was removed: the chat keeps it, and is let go to no later entry's or the pool's.
    expect(await after([{ ...entry, removed: true }])).toEqual([entry]);
    const never = { model: "openrouter/z-ai/glm-5", profileId: "openrouter:gone", removed: true as const };
    expect(await after([entry, never])).toEqual([entry]);
    // A chat set to a model of its own is on no entry.
    expect(await after(undefined, "anthropic/claude-sonnet-5-5")).toBeUndefined();
  });

  it("keep an entry whose account was removed when nothing is held after a restart, and a start leaves it out", async () => {
    const gone = { model: "anthropic/claude-opus-5-5", profileId: "anthropic:gone", removed: true as const };
    const models = { ...SERVED, entryAccounts: [gone] };
    const entriesOf = (d: ReturnType<typeof deps>) =>
      (d.ensureKey.mock.calls.at(-1) as unknown as [{ models: HarnessEndpointModels }])[0].models.entryAccounts;
    const running = deps({ wasRouted: true, models });
    await turn(running);
    expect(entriesOf(running)).toEqual([gone]);
    const starting = deps({ models });
    await start(starting);
    expect(entriesOf(starting)).toEqual([]);
  });

  it("stay routed when its models cannot be read, its key let go or not", async () => {
    const d = deps({ wasRouted: true });
    d.servedModels.mockRejectedValueOnce(new Error("catalogue busy"));
    expect(await turn(d)).toBe(true);
  });

  it("are refused, keeping the route, when no key can be made this time, rather than run with no login", async () => {
    const d = deps({ wasRouted: true, ensured: false });
    await expect(turn(d)).rejects.toThrow(/no endpoint key could be made/u);
    expect(d.endKey).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
  });

  // A-1125-42 (25 Nov 2026): a stopped session's turn said "Try again in a moment" to a wait that would never end.
  it("of a stopped session are refused, saying it is stopped and who resumes it, never to try again", async () => {
    const LEAD = "agent:arc-manager:subagent:a2a-lead";
    const d = {
      ...deps({ wasRouted: true, ensured: false }),
      stopOf: vi.fn(async () => ({ haltedAt: 1, lead: LEAD })),
    };
    const refused = turn(d);
    await expect(refused).rejects.toThrow(/its session is stopped \(halted by its lead or the operator\)/u);
    await expect(turn(d)).rejects.toThrow(`A message from its lead (${LEAD}) or from the operator resumes it.`);
    await expect(turn(d)).rejects.not.toThrow(/Try again/u);
    expect(d.stopOf).toHaveBeenCalledWith(SESSION);
  });

  it("of a session that never went through Arc are refused, saying to start a new chat", async () => {
    await expect(turn(deps({ wasRouted: false }))).rejects.toThrow(/Start a new chat/u);
  });
});

describe("the route a routed session's processes read", () => {
  it("stays routed after its key is taken, as a Trashed chat's is before its cut turn's cancel", async () => {
    holdHarnessSessionKey({
      keyId: "ak_trashed",
      sessionKey: SESSION,
      harness: "claude",
      access: { token: "ek_trashed", endpoints: {} }, // secret-scan-ok: a test fixture
    });
    expect(await start(deps())).toBe(true);

    takeHeldHarnessSessionKey(SESSION);

    expect(readHarnessSessionEndpointAccess(SESSION)).toBeUndefined();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
    expect(harnessSessionGoesThroughEndpoint(SESSION.toUpperCase())).toBe(true);
  });

  it("is no route once a start is refused, and for every session that never routed", async () => {
    expect(await start(deps())).toBe(true);
    await expect(start(deps({ plan: false }))).rejects.toThrow();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    expect(harnessSessionGoesThroughEndpoint("agent:claude:acp:never-routed")).toBe(false);
  });

  it("stays routed when its route cannot be read, once this gateway has routed it", async () => {
    expect(await start(deps())).toBe(true);
    const unreadable = deps();
    unreadable.wasRouted.mockRejectedValueOnce(new Error("session store busy"));
    expect(await turn(unreadable)).toBe(true);
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
  });

  it("is no route when its start could not be decided", async () => {
    expect(await start(deps())).toBe(true);
    const failing = deps();
    failing.ensureKey.mockRejectedValueOnce(new Error("seat store busy"));
    await expect(start(failing)).rejects.toThrow("seat store busy");
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
  });
});
