// The fallback walk passes over a model whose every account is switched off for the kind of turn it runs (Use in Arc
// step 7, T-1206): an unattended turn never dispatches a model only an account off for unattended work could serve,
// and says why in the attempt it leaves behind.
//
// The double is `ensureAuthProfileStore` only (the disk boundary), as in model-fallback.account-wide-cooldown.test.ts;
// the order, the one account-use decider and the walk run real. `run` stands in for the provider call.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let makeCfg: FixtureModule["makeConnectedModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const PRIMARY = { provider: "openai", model: "gpt-4.1-mini" };
const FALLBACK = { provider: "anthropic", model: "claude-haiku-3-5" };
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

/**
 * The primary's provider has one account, switched off for unattended work (and, with `offInArc`, off in Arc too); the
 * fallback's has none (an env key).
 */
function store(offInArc = false): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai:only": {
        provider: "openai",
        type: "api_key",
        key: "fixture-openai-key", // secret-scan-ok: inert fixture
      },
    },
    unattendedUse: { "openai:only": OFF },
    ...(offInArc ? { arcUse: { "openai:only": OFF } } : {}),
  } as AuthProfileStore;
}

function chainCfg(): PlayerOneConfig {
  return makeCfg({
    // The router keeps a chain row only for a connected provider (#1000). The fallback's provider has no stored
    // account here, so a declared profile is what connects it; the primary's is connected by its stored account.
    auth: { profiles: { [`${FALLBACK.provider}:default`]: { provider: FALLBACK.provider, mode: "api_key" } } },
    agents: {
      defaults: {
        model: {
          primary: `${PRIMARY.provider}/${PRIMARY.model}`,
          fallbacks: [`${FALLBACK.provider}/${FALLBACK.model}`],
        },
      },
    },
  } as unknown as Partial<PlayerOneConfig>);
}

async function walk(turnContext?: { unattended?: boolean; outside?: boolean }, offInArc = false) {
  mockedEnsureAuthProfileStore.mockReturnValue(store(offInArc));
  const run = vi.fn(async (_provider: string, _model: string) => "ok");
  const result = await runWithModelFallback({
    cfg: chainCfg(),
    provider: PRIMARY.provider,
    model: PRIMARY.model,
    ...(turnContext ? { turnContext: { unattended: false, outside: false, ...turnContext } } : {}),
    run,
  });
  return { result, dispatched: run.mock.calls.map(([provider, model]) => `${provider}/${model}`) };
}

describe("runWithModelFallback for a turn its accounts are switched off for", () => {
  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;
  });

  afterEach(() => {
    resetFixture?.();
    vi.restoreAllMocks();
  });

  it("passes over the primary on an unattended turn and runs the fallback", async () => {
    const { result, dispatched } = await walk({ unattended: true });

    expect(dispatched).toEqual([`${FALLBACK.provider}/${FALLBACK.model}`]);
    expect(result.result).toBe("ok");
    const skipped = result.attempts.find(
      (attempt) => attempt.provider === PRIMARY.provider && attempt.model === PRIMARY.model,
    );
    // One reason per refusal (T-1207-use-in-arc-refusal-names-both-reasons): the unattended switch alone, never joined,
    // and a refusal by choice rather than a credentials fault (T-1207).
    expect(skipped?.error).toContain("is not used for unattended work. Turn it on in its account window.");
    expect(skipped?.error).not.toContain("other people's work");
    expect(skipped).toMatchObject({ reason: "no_usable_account", code: "not_for_unattended" });
  });

  // #1020's all-off skip meets this one: an account off in Arc says so first, on an unattended turn too, never "not used
  // for unattended work" (the decider answers not_used_in_arc before not_for_unattended).
  it("says not_used_in_arc for an account off in Arc on an unattended turn", async () => {
    const { result, dispatched } = await walk({ unattended: true }, true);

    expect(dispatched).toEqual([`${FALLBACK.provider}/${FALLBACK.model}`]);
    const skipped = result.attempts.find(
      (attempt) => attempt.provider === PRIMARY.provider && attempt.model === PRIMARY.model,
    );
    expect(skipped).toMatchObject({ reason: "no_usable_account", code: "not_used_in_arc" });
    expect(skipped?.error).not.toContain("is not used for unattended work");
  });

  // Read by an outsider (T-1207 Done Gate): the same skip gives the reason only, never the account or "turn it on".
  it("tells an outsider's unattended turn the reason only when it passes over the primary", async () => {
    const { result, dispatched } = await walk({ unattended: true, outside: true });

    expect(dispatched).toEqual([`${FALLBACK.provider}/${FALLBACK.model}`]);
    const skipped = result.attempts.find(
      (attempt) => attempt.provider === PRIMARY.provider && attempt.model === PRIMARY.model,
    );
    // The decider names the first switch that refuses it (an API key's "Other people's use" may be off by default too);
    // whichever it is, the words are the reason alone.
    const words: Record<string, string> = {
      not_for_unattended: "This isn't used for unattended work.",
      not_for_others: "This isn't used for other people's chats.",
    };
    expect(skipped?.reason).toBe("no_usable_account");
    expect(skipped?.error).toBe(words[String(skipped?.code)]);
  });

  it("tells an outsider the reason only for an account off in Arc", async () => {
    const { result } = await walk({ outside: true }, true);
    const skipped = result.attempts.find(
      (attempt) => attempt.provider === PRIMARY.provider && attempt.model === PRIMARY.model,
    );
    expect(skipped).toMatchObject({ reason: "no_usable_account", code: "not_used_in_arc" });
    expect(skipped?.error).toBe("This isn't available.");
  });

  it.each([
    ["first", ["openai:only", "openai:other"]],
    ["last", ["openai:other", "openai:only"]],
  ])(
    "runs the next model, and never another only-when-picked account, when the picked one (%s) is off for the turn",
    async (_place, order) => {
      const base = store();
      mockedEnsureAuthProfileStore.mockReturnValue({
        ...base,
        profiles: {
          ...base.profiles,
          "openai:other": {
            provider: "openai",
            type: "api_key",
            key: "fixture-openai-other-key", // secret-scan-ok: inert fixture
          },
        },
        order: { openai: order },
        accountPlace: { "openai:only": "not_routable", "openai:other": "not_routable" },
      });
      const run = vi.fn(async (_provider: string, _model: string) => "ok");
      const result = await runWithModelFallback({
        cfg: chainCfg(),
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        namedProfileId: "openai:only",
        turnContext: { unattended: true, outside: false },
        run,
      });

      expect(run.mock.calls.map(([provider, model]) => `${provider}/${model}`)).toEqual([
        `${FALLBACK.provider}/${FALLBACK.model}`,
      ]);
      expect(result.attempts.find((attempt) => attempt.provider === PRIMARY.provider)).toMatchObject({
        reason: "no_usable_account",
        code: "not_for_unattended",
      });
    },
  );

  // CONTROL: a turn somebody watches keeps the primary, as before.
  it("still runs the primary on an attended turn", async () => {
    const { dispatched } = await walk({});

    expect(dispatched[0]).toBe(`${PRIMARY.provider}/${PRIMARY.model}`);
  });
});
