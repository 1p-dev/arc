import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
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
    plan?: boolean | "no-model" | Error;
    wasRouted?: boolean;
    ensured?: boolean;
    models?: HarnessEndpointModels;
  } = {},
) {
  return {
    routingAccount: vi.fn(async (): Promise<"routes" | "no-model" | "no-account"> => {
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
const start = (d: HarnessEndpointDeps, over: { pinnedModel?: string; routingProfile?: string; agent?: string } = {}) =>
  routeHarnessSession({
    cfg,
    sessionKey: SESSION,
    agent: over.agent ?? "claude",
    runtime: routing,
    deps: d,
    starting: true,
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

  it("is refused, naming the list, when no account in it serves its models, and makes no key", async () => {
    const d = deps({ plan: false });
    await expect(start(d)).rejects.toThrow(/Claude Code's account list \(Admin, Harnesses\)/u);
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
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

  // Review of lane W, 23 Nov 2026: a harness that bills per token gets no model nobody chose (`served-models.ts`), so a
  // session of it with no model is refused, saying to choose one.
  it("is refused, saying to choose a model, when it has no model and the endpoint gives it none to start on", async () => {
    await expect(start(deps({ models: { served: [] } }), { agent: "copilot" })).rejects.toThrow(
      /serves none of the models it may start on.*Choose a model/su,
    );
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
