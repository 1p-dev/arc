import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  harnessSessionGoesThroughEndpoint,
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
  takeHeldHarnessSessionKey,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";

/**
 * The rule that decides whether a harness session goes through Arc's endpoint (`harness-endpoint.ts`): decided as the
 * session starts, when its backend can route that harness and Arc holds a plan account for it, and kept for the
 * session's life. Otherwise the harness keeps its own login.
 */

const cfg = {} as PlayerOneConfig;
const SESSION = "agent:claude:acp:22222222-2222-4222-8222-222222222222";
const START = { resumesOwnSession: false };

const SERVED = {
  main: "claude-opus-5-5",
  served: [{ id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" } }],
};

function deps(
  over: {
    plan?: boolean | "no-model" | Error;
    wasRouted?: boolean;
    ensured?: boolean;
    models?: typeof SERVED | { served: [] };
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
    servedModels: vi.fn(async (): Promise<{ main?: string; served: typeof SERVED.served }> => over.models ?? SERVED),
    ensureKey: vi.fn(async () => over.ensured ?? true),
    endKey: vi.fn(async () => {}),
  } satisfies HarnessEndpointDeps;
}

function runtime(routes?: (agent: string) => boolean): AcpRuntime {
  return (routes ? { routesThroughEndpoint: ({ agent }: { agent: string }) => routes(agent) } : {}) as AcpRuntime;
}

const routing = runtime(() => true);

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("whether a harness session goes through Arc's endpoint", () => {
  it("does, from its start, when its backend routes the harness and Arc holds a plan account for it", async () => {
    const d = deps();
    const routed = await routeHarnessSession({
      cfg,
      sessionKey: SESSION,
      agent: "Claude",
      runtime: routing,
      deps: d,
      starting: START,
    });

    expect(routed).toBe(true);
    expect(d.routingAccount).toHaveBeenCalledWith({ harness: "claude", cfg });
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude", models: SERVED });
  });

  it("does not, from its start, when Arc holds no plan account: the harness keeps its own login", async () => {
    const d = deps({ plan: false });

    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        starting: START,
      }),
    ).toBe(false);
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("does not for a session started to resume the harness's own session, where that session is", async () => {
    const d = deps();

    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        starting: { resumesOwnSession: true },
      }),
    ).toBe(false);
    expect(d.routingAccount).not.toHaveBeenCalled();
  });

  it("keeps a session that started routed on the endpoint at every later start and turn, whatever the accounts say", async () => {
    const d = deps({ plan: false, wasRouted: true });

    expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: d })).toBe(
      true,
    );
    expect(d.routingAccount).not.toHaveBeenCalled();
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude", models: SERVED });
  });

  it("does not, from its start, when the endpoint does not serve the harness's model: it keeps its own login (roll 120)", async () => {
    const d = deps({ models: { served: [] } });

    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        starting: START,
      }),
    ).toBe(false);
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("keeps a routed session routed when its model stops being served, with the models it is given now", async () => {
    const d = deps({ wasRouted: true, models: { served: [] } });

    expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: d })).toBe(
      true,
    );
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude", models: { served: [] } });
  });

  it("keeps a routed session routed when the endpoint's models cannot be read, its key let go or not", async () => {
    const d = {
      ...deps({ wasRouted: true }),
      servedModels: vi.fn(async () => Promise.reject(new Error("no model source"))),
    };

    expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: d })).toBe(
      true,
    );
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "claude" });
  });

  it("reads the models for the model pinned on the session itself", async () => {
    const d = deps();
    await routeHarnessSession({
      cfg,
      sessionKey: SESSION,
      agent: "claude",
      runtime: routing,
      deps: d,
      starting: START,
      pinnedModel: "anthropic/claude-sonnet-5-5",
    });

    expect(d.servedModels).toHaveBeenCalledWith({ harness: "claude", cfg, pinned: "anthropic/claude-sonnet-5-5" });
  });

  it("starts on its own login when the endpoint's models cannot be read", async () => {
    const d = { ...deps(), servedModels: vi.fn(async () => Promise.reject(new Error("no model source"))) };

    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        starting: START,
      }),
    ).toBe(false);
  });

  it("keeps a session that started on its own login there, a plan account connected since included", async () => {
    const d = deps({ plan: true, wasRouted: false });

    expect(await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: d })).toBe(
      false,
    );
    expect(d.ensureKey).not.toHaveBeenCalled();
  });

  it("never routes a harness its backend cannot point at the endpoint, and reads no accounts for it", async () => {
    for (const backend of [runtime(), runtime((agent) => agent === "codex")]) {
      const d = deps({ wasRouted: true });
      expect(
        await routeHarnessSession({
          cfg,
          sessionKey: SESSION,
          agent: "claude",
          runtime: backend,
          deps: d,
          starting: START,
        }),
      ).toBe(false);
      expect(d.routingAccount).not.toHaveBeenCalled();
      expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
    }
  });

  it("is false when no key can be made, so the harness keeps its own login for that start", async () => {
    const d = deps({ ensured: false });

    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: d,
        starting: START,
      }),
    ).toBe(false);
  });

  it("keeps the session as it is when the accounts cannot be read, never ending a key it holds", async () => {
    const failing = deps({ plan: new Error("store busy") });
    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: failing,
        starting: START,
      }),
    ).toBe(false);
    failing.endKey.mockClear();

    holdHarnessSessionKey({
      keyId: "ak_held",
      sessionKey: SESSION,
      harness: "claude",
      access: { token: "ek_held", endpoints: {} }, // secret-scan-ok: a test fixture
    });
    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: failing,
        starting: START,
      }),
    ).toBe(true);
    expect(failing.endKey).not.toHaveBeenCalled();
  });
});

/**
 * A harness agent on Arc's account never falls back to its harness's own login (host.example.com, 21 Nov: an agent made on
 * Arc's account with no model was started on its harness's own login and told it was not authenticated, the wrong
 * fix). Its session fails instead, saying why, and leaves no key and no route behind.
 */
describe("a session of a harness agent on Arc's account", () => {
  const OPENCODE_SESSION = "agent:oc:acp:33333333-3333-4333-8333-333333333333";
  const arcStart = (d: HarnessEndpointDeps, over: { pinnedModel?: string; starting?: typeof START } = {}) =>
    routeHarnessSession({
      cfg,
      sessionKey: OPENCODE_SESSION,
      agent: "opencode",
      runtime: routing,
      deps: d,
      starting: over.starting ?? START,
      account: "arc",
      ...(over.pinnedModel ? { pinnedModel: over.pinnedModel } : {}),
    });

  it("goes through Arc when it can, on the model pinned on it", async () => {
    const d = deps();
    expect(await arcStart(d, { pinnedModel: "anthropic/claude-opus-5-5" })).toBe(true);
    expect(d.routingAccount).toHaveBeenCalledWith({ harness: "opencode", cfg, pinned: "anthropic/claude-opus-5-5" });
  });

  it("with no model and none of its harness's own, fails saying to choose one in the agent's settings", async () => {
    const d = deps({ plan: "no-model" });
    const failure = arcStart(d);
    await expect(failure).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    const message = String(((await failure.catch((error: unknown) => error)) as Error).message);
    expect(message).toContain("Arc's account");
    expect(message).toContain("Choose a model in the agent's settings.");
    expect(message).toContain("OpenCode");
    expect(message).not.toMatch(/not authenticated|harness_setup/u);
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(d.endKey).toHaveBeenCalledWith(OPENCODE_SESSION, "released");
    expect(harnessSessionGoesThroughEndpoint(OPENCODE_SESSION)).toBe(false);
  });

  it("with no account in its list for its model, fails naming the list and the model", async () => {
    const failure = arcStart(deps({ plan: false }), { pinnedModel: "openai/gpt-5.5" });
    await expect(failure).rejects.toThrow(/account list \(Admin, Harnesses\) can serve openai\/gpt-5\.5/u);
  });

  it("fails on a model Arc's endpoint does not serve, and on a start that resumes its own login's session", async () => {
    await expect(arcStart(deps({ models: { served: [] } }), { pinnedModel: "anthropic/old" })).rejects.toThrow(
      /does not serve anthropic\/old/u,
    );
    await expect(arcStart(deps(), { starting: { resumesOwnSession: true } })).rejects.toThrow(
      /resumes a session of its own login/u,
    );
  });

  // host.example.com, 21 Nov: a new chat's first message starts its session before the chat's row is written, and a key for a
  // session with no row is refused (`session-gone`), so every new chat on Arc's account failed its start.
  it("starts routed when Arc can serve it and its key cannot be made yet, and makes the key at its first turn", async () => {
    const start = deps({ ensured: false });
    expect(await arcStart(start, { pinnedModel: "anthropic/claude-opus-5-5" })).toBe(true);
    expect(harnessSessionGoesThroughEndpoint(OPENCODE_SESSION)).toBe(true);

    const firstTurn = deps({ wasRouted: false });
    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: OPENCODE_SESSION,
        agent: "opencode",
        runtime: routing,
        deps: firstTurn,
        account: "arc",
        pinnedModel: "anthropic/claude-opus-5-5",
      }),
    ).toBe(true);
    expect(firstTurn.ensureKey).toHaveBeenCalledWith({
      sessionKey: OPENCODE_SESSION,
      harness: "opencode",
      models: SERVED,
    });
  });

  it("refuses a turn of a routed session whose key cannot be made, keeping its route, rather than run with no login", async () => {
    expect(await arcStart(deps())).toBe(true);
    const turn = routeHarnessSession({
      cfg,
      sessionKey: OPENCODE_SESSION,
      agent: "opencode",
      runtime: routing,
      deps: deps({ ensured: false }),
      account: "arc",
    });
    await expect(turn).rejects.toThrow(/no endpoint key could be made.*Try again in a moment\./u);
    expect(harnessSessionGoesThroughEndpoint(OPENCODE_SESSION)).toBe(true);
  });

  it("fails at a later turn of a session that never went through Arc, rather than run it on its own login", async () => {
    const d = deps({ wasRouted: false });
    await expect(
      routeHarnessSession({
        cfg,
        sessionKey: OPENCODE_SESSION,
        agent: "opencode",
        runtime: routing,
        deps: d,
        account: "arc",
      }),
    ).rejects.toThrow(/started on its own login.*Start a new chat\./u);
  });

  it("fails when its backend cannot point it at Arc's endpoint", async () => {
    await expect(
      routeHarnessSession({
        cfg,
        sessionKey: OPENCODE_SESSION,
        agent: "opencode",
        runtime: runtime(() => false),
        deps: deps(),
        starting: START,
        account: "arc",
      }),
    ).rejects.toThrow(/cannot point it at Arc's endpoint/u);
  });

  it("is the old rule for an agent on its own login, and for a harness started by name: its own login, no failure", async () => {
    for (const account of ["own", undefined] as const) {
      expect(
        await routeHarnessSession({
          cfg,
          sessionKey: OPENCODE_SESSION,
          agent: "opencode",
          runtime: routing,
          deps: deps({ plan: "no-model" }),
          starting: START,
          ...(account ? { account } : {}),
        }),
      ).toBe(false);
    }
  });
});

// The orchestrator's ruling, 21 Nov: `own` means the harness's own login, even when Arc holds an account for it (the
// plan's "its own login stays possible"). Before, such an agent went through Arc whenever Arc held one.
describe("a session of a harness agent on its own login", () => {
  it("never goes through Arc, even when Arc holds an account for it, and reads no accounts for it", async () => {
    const d = deps();
    const routed = await routeHarnessSession({
      cfg,
      sessionKey: SESSION,
      agent: "claude",
      runtime: routing,
      deps: d,
      starting: START,
      account: "own",
      pinnedModel: "anthropic/claude-opus-5-5",
    });

    expect(routed).toBe(false);
    expect(d.routingAccount).not.toHaveBeenCalled();
    expect(d.servedModels).not.toHaveBeenCalled();
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
  });

  it("goes through Arc as before for the same harness started by name, with no agent's row", async () => {
    expect(
      await routeHarnessSession({
        cfg,
        sessionKey: SESSION,
        agent: "claude",
        runtime: routing,
        deps: deps(),
        starting: START,
      }),
    ).toBe(true);
  });
});

// Lane O, 22 Nov 2026 (Frank: every harness talks only to Arc's endpoint): GitHub Copilot CLI and Gemini CLI have no
// sign-in of their own in Arc. A row or a start that says its own login is read as Arc's account, and a session the
// endpoint cannot route is refused with a sentence, never run on a login of its own.
describe("a session of a harness with no sign-in of its own", () => {
  const COPILOT_SESSION = "agent:cp:acp:44444444-4444-4444-8444-444444444444";
  const start = (d: HarnessEndpointDeps, over: { account?: "arc" | "own"; runtime?: AcpRuntime } = {}) =>
    routeHarnessSession({
      cfg,
      sessionKey: COPILOT_SESSION,
      agent: "copilot",
      runtime: over.runtime ?? routing,
      deps: d,
      starting: START,
      ...(over.account ? { account: over.account } : {}),
    });

  it("goes through Arc even when its row says its own login, and when it is started by name", async () => {
    const d = deps();
    expect(await start(d, { account: "own" })).toBe(true);
    expect(d.routingAccount).toHaveBeenCalled();
    expect(await start(deps())).toBe(true);
  });

  it("is refused, never started on a login of its own, when no account of its list serves it", async () => {
    const failure = start(deps({ plan: false }), { account: "own" });
    await expect(failure).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    const message = String(((await failure.catch((error: unknown) => error)) as Error).message);
    expect(message).toContain("through Arc's endpoint");
    expect(message).not.toMatch(/own login\./u);
    expect(harnessSessionGoesThroughEndpoint(COPILOT_SESSION)).toBe(false);
  });

  it("is refused with a sentence where Arc's endpoint does not serve it, with no step to an own login", async () => {
    const failure = start(deps(), { runtime: runtime(() => false) });
    const message = String(((await failure.catch((error: unknown) => error)) as Error).message);
    expect(message).toContain("no sign-in of its own in Arc");
    expect(message).not.toContain("Set the agent to its own login");
  });
});

/**
 * The route as the session's processes read it (`harnessSessionGoesThroughEndpoint`): it outlives the session's key, so
 * a process spawned after the key ended is not given the harness's own login. Roll 126 on mai: a keyed harness whose
 * chat was Trashed mid-turn had its key taken first, and the cut turn's cancel and status spawns then projected the
 * operator's Claude login over `~/.claude/.credentials.json`.
 */
describe("the route a routed session's processes read", () => {
  const start = (d: HarnessEndpointDeps) =>
    routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: d, starting: START });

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

  it("is the harness's own login again once a start decides so, and for every session that never routed", async () => {
    expect(await start(deps())).toBe(true);
    expect(await start(deps({ plan: false }))).toBe(false);

    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    expect(harnessSessionGoesThroughEndpoint("agent:claude:acp:never-routed")).toBe(false);
  });

  it("stays routed when no key can be made for it this time (its chat halted), so no login is projected for it", async () => {
    // Found reviewing the roll 126 fix: a key refused for a halted chat sent its delete's spawns to its own login.
    expect(await start(deps())).toBe(true);
    const refused = deps({ wasRouted: true, ensured: false });

    expect(
      await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: refused }),
    ).toBe(true);
    expect(refused.ensureKey).toHaveBeenCalled();
    expect(refused.endKey).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
  });

  it("stays routed when its route cannot be read, once this gateway has routed it", async () => {
    expect(await start(deps())).toBe(true);
    const unreadable = deps();
    unreadable.wasRouted.mockRejectedValueOnce(new Error("session store busy"));

    expect(
      await routeHarnessSession({ cfg, sessionKey: SESSION, agent: "claude", runtime: routing, deps: unreadable }),
    ).toBe(true);
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(true);
  });

  it("is the harness's own login when its route could not be decided, as the start goes on", async () => {
    expect(await start(deps())).toBe(true);
    const failing = deps();
    failing.ensureKey.mockRejectedValueOnce(new Error("seat store busy"));

    await expect(start(failing)).rejects.toThrow("seat store busy");
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
  });
});
