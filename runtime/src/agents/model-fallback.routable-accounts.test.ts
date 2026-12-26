import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { accountUseRefusalMessage } from "./auth-profiles/account-use-refusal.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import {
  ModelFallbackFailureError,
  presentTerminalModelFailure,
  serializeTerminalModelFailure,
} from "./model-fallback-failure.js";
import { passOverNotRoutableFallbacks, resolveKeysThatCouldServe } from "./model-fallback-routable.js";
import { runWithModelFallback } from "./model-fallback.js";
import { chatAccountFactsFromStore, chatRowJudge } from "./routing/chat-row-routability.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";
import { sandboxedAccountRef } from "./tools/sandboxed-profile-ids.js";
import { accountRefForReader } from "./turn-use-scope.js";

// Routable model lists, phase 1, the fallback walk: a subscription at its limit
// ends the turn with a card that names the key that could answer, and never
// calls it; once the key is made routable, the same failure is served by it.

const HOUR = 60 * 60 * 1000;

/** The one rule over a store, as the walk reads it. */
function judgeOf(store: AuthProfileStore | null) {
  return chatRowJudge(chatAccountFactsFromStore(store));
}
const SUB = "anthropic:max";
const KEY = "anthropic:work";

function store(extra: Partial<AuthProfileStore> = {}, subCooled = true): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      [SUB]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: now + HOUR },
      [KEY]: {
        type: "api_key",
        provider: "anthropic",
        key: "sk-test", // secret-scan-ok
        metadata: { displayName: "work" },
      },
      "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
      "openai-codex:me": { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: now + HOUR },
    },
    order: { anthropic: [SUB, KEY] },
    // Placed not routable when it was added beside the subscription (decided once).
    accountPlace: { [KEY]: "not_routable" },
    usageStats: subCooled
      ? {
          [SUB]: {
            usageCooldownUntil: now + 3 * HOUR,
            usageCooldownReason: "rate-limit-burst",
          },
        }
      : {},
    ...extra,
  };
}

function rateLimited(provider: string, model: string) {
  return new FailoverError(`429 usage limit reached for ${provider}/${model}`, {
    reason: "rate_limit",
    provider,
    model,
  });
}

describe("a subscription at its limit with an API key beside it", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  async function walk(
    accounts: AuthProfileStore,
    run: (provider: string, model: string) => Promise<string>,
    sandboxed = false,
  ) {
    return withStateDirEnv("routable-walk-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(accounts, agentDir);
      const cfg = makeModelFallbackCfg({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
      } as never);
      // The operator's own chat: the card names the key that could answer (an outsider's names none, T-1207).
      return runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-5",
        agentDir,
        turnContext: { outside: false, unattended: false },
        ...(sandboxed ? { sandboxed: true } : {}),
        run,
      });
    });
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "ends the turn with a card that offers the key as the way that bills, never as the step it leads with",
    async () => {
      const run = vi.fn(async (provider: string, model: string) => {
        throw rateLimited(provider, model);
      });
      const failure = await walk(store(), run).then(
        () => undefined,
        (error: unknown) => error as { presentation: ReturnType<typeof presentTerminalModelFailure> },
      );
      expect(failure?.presentation.reason).toBe("rate_limit");
      const card = failure?.presentation.noAnswer;
      expect(card?.paid).toMatchObject({
        ref: "anthropic/claude-opus-5",
        account: "work",
        profileId: KEY,
        bill: "bills",
      });
      expect(card?.use).toBeUndefined();
      expect(card?.accounts).toContainEqual(expect.objectContaining({ profileId: SUB, reason: "limited_no_time" }));
      expect(failure?.presentation.message).not.toContain("/model");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "gives a sandboxed session's walk no key to pick and no account's name or id",
    async () => {
      const run = vi.fn(async (provider: string, model: string) => {
        throw rateLimited(provider, model);
      });
      const failure = await walk(store(), run, true).then(
        () => undefined,
        (error: unknown) => error as Error & { presentation: ReturnType<typeof presentTerminalModelFailure> },
      );
      expect(failure?.presentation.reason).toBe("rate_limit");
      const said = `${failure?.presentation.message ?? ""} ${failure?.message ?? ""}`;
      expect(said).not.toContain("Claude (work)");
      expect(said).not.toContain(KEY);
      expect(said).not.toContain(SUB);
      expect(said).not.toContain("pick it with /model");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "words an account in a sandboxed session's run by the stand-in its tools take",
    async () => {
      const shown: string[] = [];
      await walk(
        store({}, false),
        async () => {
          shown.push(accountRefForReader("anthropic:sam@example.com"));
          return "served";
        },
        true,
      );
      expect(shown).toEqual([sandboxedAccountRef("anthropic:sam@example.com")]);
    },
  );

  it("is served by the key once the operator makes it routable", async () => {
    const tried: string[] = [];
    const result = await walk(store({ accountPlace: { [KEY]: "routable" } }), async (provider, model) => {
      tried.push(`${provider}/${model}`);
      return "served";
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["anthropic/claude-opus-5"]);
  });

  it("is served by the key the user named for this chat", async () => {
    const tried: string[] = [];
    const result = await withStateDirEnv("routable-walk-named-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(store(), agentDir);
      const cfg = makeModelFallbackCfg({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
      } as never);
      return runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-5",
        agentDir,
        namedProfileId: KEY,
        run: async (provider, model) => {
          tried.push(`${provider}/${model}`);
          return "served";
        },
      });
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["anthropic/claude-opus-5"]);
  });
});

describe("the account a resting provider's walk names", () => {
  const SAMS = "anthropic:sam";
  const STAND_IN = /anthropic:acct-[0-9a-f]{10}/;

  afterEach(() => {
    resetModelFallbackFixture();
  });

  function samsStore(stats: NonNullable<AuthProfileStore["usageStats"]>[string]): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        [SAMS]: {
          type: "api_key",
          provider: "anthropic",
          key: "sk-test", // secret-scan-ok
          metadata: { displayName: "Sam" },
        },
        "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
      },
      accountPlace: { [SAMS]: "routable", "openai:key": "routable" },
      usageStats: { [SAMS]: stats },
    };
  }

  /** The operator's own turn, so the sandbox alone decides how the account is named. */
  async function walk(params: {
    accounts: AuthProfileStore;
    fallbacks: string[];
    sandboxed: boolean;
    run: (provider: string, model: string) => Promise<string>;
  }) {
    return withStateDirEnv("resting-walk-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(params.accounts, agentDir);
      return runWithModelFallback({
        cfg: makeModelFallbackCfg({
          agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
        } as never),
        provider: "anthropic",
        model: "claude-opus-5",
        agentDir,
        fallbacksOverride: params.fallbacks,
        turnContext: { outside: false, unattended: false },
        sandboxed: params.sandboxed,
        run: params.run,
      });
    });
  }

  it.each([{ sandboxed: true }, { sandboxed: false }])(
    "on the attempt it passes over, by its stand-in for a sandboxed session (sandboxed: $sandboxed)",
    async ({ sandboxed }) => {
      const run = vi.fn(async (provider: string) => provider);
      const served = await walk({
        accounts: samsStore({
          usageCooldownUntil: Date.now() + 3 * HOUR,
          usageCooldownReason: "rate-limit-burst",
        }),
        fallbacks: ["openai/gpt-4.1-mini"],
        sandboxed,
        run,
      });

      expect(served.result).toBe("openai");
      expect(run).toHaveBeenCalledTimes(1);
      const said = served.attempts[0]?.error ?? "";
      if (sandboxed) {
        expect(said).toMatch(STAND_IN);
        expect(said).not.toContain("Sam");
        expect(said).not.toContain(SAMS);
      } else {
        expect(said).toContain("Sam");
        expect(said).not.toMatch(STAND_IN);
      }
    },
  );

  it.each([{ sandboxed: true }, { sandboxed: false }])(
    "on the card for one model's own limit, by its stand-in for a sandboxed session (sandboxed: $sandboxed)",
    async ({ sandboxed }) => {
      const run = vi.fn(async (provider: string) => provider);
      const failure = await walk({
        accounts: samsStore({
          modelCooldowns: { "claude-opus-5": { until: Date.now() + 3 * HOUR, reason: "usage_limit_reached" } },
        }),
        fallbacks: [],
        sandboxed,
        run,
      }).then(
        () => undefined,
        (error: unknown) => error as Error & { presentation: ReturnType<typeof presentTerminalModelFailure> },
      );

      expect(run).not.toHaveBeenCalled();
      expect(failure?.presentation.title).toMatch(/can't answer right now$/);
      const card = failure?.presentation.message ?? "";
      if (sandboxed) {
        expect(card).toMatch(STAND_IN);
        expect(`${card} ${failure?.message}`).not.toContain("Sam");
        expect(`${card} ${failure?.message}`).not.toContain(SAMS);
      } else {
        expect(card).toContain("Sam: usage limit for this model reached.");
        expect(card).not.toMatch(STAND_IN);
      }
    },
  );

  it.each([
    {
      shown: "in its message",
      stats: () => ({
        modelCooldowns: { "claude-opus-5": { until: Date.now() + 3 * HOUR, reason: "usage_limit_reached" } },
      }),
      sandboxed: true,
      where: "message",
      inAttempts: true,
    },
    {
      shown: "in its message, for a short pause",
      stats: () => ({ usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "rate-limit-burst" }),
      sandboxed: true,
      where: "message",
      inAttempts: true,
    },
    {
      shown: "in its message alone, the attempt naming no account",
      stats: () => ({}),
      sandboxed: true,
      where: "message",
      inAttempts: false,
    },
    {
      shown: "nowhere, the session having no sandbox",
      stats: () => ({ usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "rate-limit-burst" }),
      sandboxed: false,
      where: undefined,
      inAttempts: false,
    },
  ])(
    "marks the failure whose words show an id in place of a name: $shown",
    async ({ stats, sandboxed, where, inAttempts }) => {
      const failure = await walk({
        accounts: samsStore(stats()),
        fallbacks: [],
        sandboxed,
        run: async (provider, model) => {
          throw rateLimited(provider, model);
        },
      }).then(
        () => undefined,
        (error: unknown) => error as ModelFallbackFailureError,
      );

      expect(failure).toBeInstanceOf(ModelFallbackFailureError);
      const sent = serializeTerminalModelFailure(failure!);
      expect(sent.accountIdsShown).toBe(where);
      expect(STAND_IN.test(sent.message)).toBe(where === "message");
      expect(sent.attempts.some((attempt) => STAND_IN.test(attempt.error))).toBe(inAttempts);
      // The card's "Why am I seeing this?" panel draws these: no stand-in is in them, so it needs no line of its own.
      expect(JSON.stringify([sent.why, sent.errors, sent.trace, sent.remedy])).not.toMatch(STAND_IN);
    },
  );

  it("wraps the candidate run in a sandboxed reader and rewrites account ids in its thrown errors", async () => {
    const accounts = samsStore({});
    const failure = await walk({
      accounts,
      fallbacks: [],
      sandboxed: true,
      run: async () => {
        const refusal = accountUseRefusalMessage(accounts, SAMS, "not_for_unattended", {
          outside: false,
          unattended: true,
        });
        throw new FailoverError(`${refusal} (${SAMS})`, {
          reason: "no_usable_account",
          code: "not_for_unattended",
          provider: "anthropic",
          model: "claude-opus-5",
        });
      },
    }).then(
      () => undefined,
      (error: unknown) => error as ModelFallbackFailureError,
    );

    expect(failure).toBeInstanceOf(ModelFallbackFailureError);
    const said = `${failure?.presentation.message ?? ""} ${failure?.message ?? ""}`;
    expect(said).toContain("This isn't used for unattended work.");
    expect(said).toMatch(STAND_IN);
    expect(said).not.toContain("Sam");
    expect(said).not.toContain(SAMS);
  });
});

describe("the walk's failover targets", () => {
  it("drops a candidate after the first whose provider has no account that may be picked by itself", () => {
    const accounts = store({ accountPlace: { "openai:key": "not_routable" } }, false);
    const { candidates, passedOver } = passOverNotRoutableFallbacks({
      candidates: [
        { provider: "anthropic", model: "claude-opus-5" },
        { provider: "openai", model: "gpt-6-sol" },
        { provider: "openai-codex", model: "gpt-6-sol" },
      ],
      judge: judgeOf(accounts),
    });
    expect(candidates.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "anthropic/claude-opus-5",
      "openai-codex/gpt-6-sol",
    ]);
    expect(passedOver).toEqual([{ ref: "openai/gpt-6-sol", outcome: "skipped", reason: "account_not_routable" }]);
  });

  it("keeps the first candidate whatever its accounts are, since it is the choice made on purpose", () => {
    const accounts = store({ accountPlace: { "openai:key": "not_routable" } }, false);
    const { candidates } = passOverNotRoutableFallbacks({
      candidates: [
        { provider: "openai", model: "gpt-6-sol" },
        { provider: "anthropic", model: "claude-opus-5" },
      ],
      judge: judgeOf(accounts),
    });
    expect(candidates).toHaveLength(2);
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. A model's
  // "Use automatically" is not that yes while its key was never allowed for chat.
  it("passes over a fallback the operator allowed while its key bills and was never allowed for chat", () => {
    const candidates = [
      { provider: "anthropic", model: "claude-opus-5" },
      { provider: "openai", model: "gpt-6-sol" },
    ];
    const allowed = new Set(["openai/gpt-6-sol"]);
    const keptOut = store({ accountPlace: { "openai:key": "not_routable" } }, false);
    const held = passOverNotRoutableFallbacks({
      candidates,
      judge: chatRowJudge({ ...chatAccountFactsFromStore(keptOut), allowed }),
    });
    expect(held.candidates.map((c) => `${c.provider}/${c.model}`)).toEqual(["anthropic/claude-opus-5"]);
    expect(held.passedOver).toEqual([
      { ref: "openai/gpt-6-sol", outcome: "skipped", reason: "account_not_routable", needsOk: true },
    ]);
    // Allowed for chat: the same fallback is taken.
    const placed = store({ accountPlace: { "openai:key": "routable" } }, false);
    expect(
      passOverNotRoutableFallbacks({
        candidates,
        judge: chatRowJudge({ ...chatAccountFactsFromStore(placed), allowed }),
      }).candidates,
    ).toEqual(candidates);
  });

  it("takes a fallback the operator allowed on a plan kept out of chat: it cannot bill", () => {
    const candidates = [
      { provider: "anthropic", model: "claude-opus-5" },
      { provider: "openai-codex", model: "gpt-6-sol" },
    ];
    const keptOut = store({ accountPlace: { "openai-codex:me": "not_routable" } }, false);
    expect(
      passOverNotRoutableFallbacks({ candidates, judge: judgeOf(keptOut) }).candidates.map((c) => c.provider),
    ).toEqual(["anthropic"]);
    expect(
      passOverNotRoutableFallbacks({
        candidates,
        judge: chatRowJudge({ ...chatAccountFactsFromStore(keptOut), allowed: new Set(["openai-codex/gpt-6-sol"]) }),
      }).candidates,
    ).toEqual(candidates);
  });

  it("keeps the model asked for whatever its key, though it waits for the operator's OK: the pick is the consent", () => {
    const keptOut = store({ accountPlace: { "openai:key": "not_routable" } }, false);
    const { candidates } = passOverNotRoutableFallbacks({
      candidates: [
        { provider: "openai", model: "gpt-6-sol" },
        { provider: "anthropic", model: "claude-opus-5" },
      ],
      judge: chatRowJudge({ ...chatAccountFactsFromStore(keptOut), allowed: new Set(["openai/gpt-6-sol"]) }),
    });
    expect(candidates).toHaveLength(2);
  });

  it("walks an instance with no stored account as it did", () => {
    const candidates = [
      { provider: "anthropic", model: "claude-opus-5" },
      { provider: "openai", model: "gpt-6-sol" },
    ];
    expect(passOverNotRoutableFallbacks({ candidates, judge: judgeOf(null) }).candidates).toEqual(candidates);
  });
});

describe("the key a limit card names", () => {
  const attempt = {
    provider: "anthropic",
    model: "claude-opus-5",
    error: "rate limited",
    reason: "rate_limit" as const,
    dispatched: true as const,
  };

  it("finds an eligible key that is kept out and is not cooling", () => {
    const keys = resolveKeysThatCouldServe({ store: store(), attempts: [attempt] });
    expect(keys.map((key) => key.profileId)).toEqual([KEY]);
    expect(keys[0]?.subject).toBe("Claude (work)");
  });

  it("names no key that is cooling, switched off, or already routable", () => {
    const cooling = store({}, true);
    cooling.usageStats = { ...cooling.usageStats, [KEY]: { usageCooldownUntil: Date.now() + HOUR } };
    expect(resolveKeysThatCouldServe({ store: cooling, attempts: [attempt] })).toEqual([]);
    expect(
      resolveKeysThatCouldServe({
        store: store({ operatorDisabled: { [KEY]: { setAt: Date.now() } } }),
        attempts: [attempt],
      }),
    ).toEqual([]);
    expect(
      resolveKeysThatCouldServe({ store: store({ accountPlace: { [KEY]: "routable" } }), attempts: [attempt] }),
    ).toEqual([]);
  });

  it("names nothing on an instance with only keys, where no key is kept out", () => {
    const keysOnly: AuthProfileStore = {
      version: 1,
      profiles: { [KEY]: { type: "api_key", provider: "anthropic", key: "sk" } }, // secret-scan-ok
    };
    expect(resolveKeysThatCouldServe({ store: keysOnly, attempts: [attempt] })).toEqual([]);
  });
});
