import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { formatKeyThatCouldServeSentence, presentTerminalModelFailure } from "./model-fallback-failure.js";
import { passOverNotRoutableFallbacks, resolveKeysThatCouldServe } from "./model-fallback-routable.js";
import { runWithModelFallback } from "./model-fallback.js";
import { chatAccountFactsFromStore, chatRowJudge } from "./routing/chat-row-routability.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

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
  return new FailoverError(`rate limited ${provider}/${model}`, { reason: "rate_limit", provider, model });
}

describe("a subscription at its limit with an API key beside it", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  async function walk(accounts: AuthProfileStore, run: (provider: string, model: string) => Promise<string>) {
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
        run,
      });
    });
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "ends the turn with a card that names the key, and the key is never the account in the order",
    async () => {
      const run = vi.fn(async (provider: string, model: string) => {
        throw rateLimited(provider, model);
      });
      const failure = await walk(store(), run).then(
        () => undefined,
        (error: unknown) => error as { presentation: ReturnType<typeof presentTerminalModelFailure> },
      );
      expect(failure?.presentation.reason).toBe("rate_limit");
      const message = failure?.presentation.message ?? "";
      expect(message).toContain("Claude (work)");
      expect(message).toContain("used for chat only when you pick it");
      expect(message).toContain(`/model anthropic/claude-opus-5@${KEY}`);
      expect(message).toContain("switch Chat on in its Used for panel under Admin → Accounts");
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

  it("says what to do in one sentence for one key, and for several", () => {
    const one = formatKeyThatCouldServeSentence([
      { provider: "anthropic", profileId: KEY, subject: "Anthropic (work)", ref: "anthropic/claude-opus-5" },
    ]);
    expect(one).toContain("Anthropic (work) is connected and could answer now");
    expect(one).toContain("bills per use");
    const many = formatKeyThatCouldServeSentence([
      { provider: "anthropic", profileId: KEY, subject: "Anthropic (work)", ref: "anthropic/claude-opus-5" },
      { provider: "openai", profileId: "openai:key", subject: "OpenAI", ref: "openai/gpt-6-sol" },
    ]);
    expect(many).toContain("Anthropic (work) and OpenAI are connected");
    expect(many).toContain("switch Chat on in their Used for panels");
    expect(formatKeyThatCouldServeSentence([])).toBeUndefined();
  });

  it("adds the sentence to a limit card and to no other", () => {
    const keys = [
      { provider: "anthropic", profileId: KEY, subject: "Anthropic (work)", ref: "anthropic/claude-opus-5" },
    ];
    const limit = presentTerminalModelFailure({ attempts: [attempt], keysThatCouldServe: keys });
    expect(limit.message).toContain("Anthropic (work)");
    expect(limit.why).toContain("Anthropic (work)");
    const timeout = presentTerminalModelFailure({
      attempts: [{ ...attempt, reason: "timeout" }],
      keysThatCouldServe: keys,
    });
    expect(timeout.message).not.toContain("Anthropic (work)");
  });
});
