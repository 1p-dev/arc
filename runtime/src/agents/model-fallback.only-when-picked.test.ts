import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { accountUsedFor, onlyWhenPickedRefusal, partitionRoutableProfiles } from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { chooseActiveCliProfile } from "./claude-cli-provision.js";
import { FailoverError } from "./failover-error.js";
import { resolveApiKeyForProvider } from "./model-auth.js";
import { presentTerminalModelFailure } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "./providers/router-account-lists.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";
import { runInTurnUseScope } from "./turn-use-scope.js";

// T-1207, Frank 7 Dec 12:55: "when i used xai subscription, it shouldnt have fallen back to xai api - because that is
// set to 'not automatically' right? i would assume that includes as a fallback". An account that is "only when you
// pick it" for chat is never a fallback; picking a model is not picking that account.

const HOUR = 60 * 60 * 1000;
const SIGN_IN = "xai:default";
const KEY = "xai:api-key";
const MODEL = "grok-4.7";

/** Frank's store on mai at 12:52, ids only: the sign-in off in Arc, the pay-per-use key only when picked for chat. */
function franksStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      [SIGN_IN]: {
        type: "oauth",
        provider: "xai",
        access: "a",
        refresh: "r",
        expires: now + HOUR,
        metadata: { displayName: "me@" },
      },
      [KEY]: {
        type: "api_key",
        provider: "xai",
        key: "xai-test", // secret-scan-ok
        metadata: { displayName: "API key" },
      },
    },
    order: { xai: [SIGN_IN, KEY] },
    accountPlace: { [KEY]: "not_routable" },
    arcUse: { [SIGN_IN]: { allowed: false, by: "operator", at: new Date(now - HOUR).toISOString() } },
    ...extra,
  };
}

/** A provider whose only account is only when picked for chat: the pick is its only way in (14 Nov). */
function keyOnlyStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openrouter:default": { type: "api_key", provider: "openrouter", key: "or-test" }, // secret-scan-ok
    },
    accountPlace: { "openrouter:default": "not_routable" },
  };
}

async function walk(
  accounts: AuthProfileStore,
  provider: string,
  model: string,
  run: (provider: string, model: string) => Promise<string>,
  namedProfileId?: string,
  turnContext: { outside: boolean; unattended: boolean } = { outside: false, unattended: false },
  extra: { sandboxed?: boolean; primaryAllowedProfileIds?: readonly string[]; fallbacksOverride?: string[] } = {},
) {
  return withStateDirEnv("only-when-picked-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(accounts, agentDir);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `${provider}/${model}` } } },
    } as never);
    return runWithModelFallback({
      cfg,
      provider,
      model,
      agentDir,
      pickedModel: true,
      ...(namedProfileId ? { namedProfileId } : {}),
      // Frank's own chat by default: the refusal names his accounts and where to pick (an outsider: the reason only).
      turnContext,
      ...extra,
      run,
    });
  });
}

describe("a model pick never falls back to an account that is only when picked (T-1207)", () => {
  afterEach(() => {
    resetModelFallbackFixture();
    resetAccountModelListsForTests();
  });

  it("Frank's case: the sign-in off in Arc, the key only when picked: refused, the provider never called", async () => {
    const run = vi.fn(async () => "served");
    const failure = await walk(franksStore(), "xai", MODEL, run).then(
      () => undefined,
      (error: unknown) => error as { message?: string; attempts?: Array<{ code?: string; error: string }> },
    );
    expect(run).not.toHaveBeenCalled();
    expect(failure).toBeDefined();
    const text = JSON.stringify(failure?.attempts ?? failure?.message);
    expect(text).toContain("only_when_picked");
    expect(text).toContain("is switched off in Arc");
    expect(text).toContain("only when you pick it");
    // Labels only: no profile id (an id can hold an email) and no ready-made pick of the pay-per-use key.
    expect(text).not.toContain(KEY);
    expect(text).toContain("switch Chat on in its Used for panel under Admin → Accounts & Pools");
    // The model picker chooses a model, not an account.
    expect(text).not.toContain("model picker");
  });

  it("the card Frank sees is the refusal's own words, never a credentials fault (not 401, no reconnect)", async () => {
    const failure = await walk(franksStore(), "xai", MODEL, async () => "served").then(
      () => undefined,
      (error: unknown) => error as { status?: number; presentation?: { title: string; message: string } },
    );
    expect(failure?.presentation?.message).toContain("you chose not to use this account in Arc");
    expect(failure?.presentation?.message).toContain("only when you pick it");
    expect(`${failure?.presentation?.title} ${failure?.presentation?.message}`).not.toMatch(/reconnect|credentials/i);
    expect(failure?.status).not.toBe(401);
  });

  // T-1207 Done Gate: the failure card is the reply an outsider's chat gets (agent-runner-execution's final payload).
  // Theirs is the plain failure: no kept-out key sentence, no /model pick, no account label, no Used for panel.
  it("an outsider's card is the plain failure; Frank's says which key can answer now and that it bills", async () => {
    const failed = (turnContext?: { outside: boolean; unattended: boolean }) =>
      walk(franksStore(), "xai", MODEL, async () => "served", undefined, turnContext).then(
        () => undefined,
        (error: unknown) => error as { presentation?: { title: string; message: string } },
      );
    const outsiders = await failed({ outside: true, unattended: false });
    const text = `${outsiders?.presentation?.title} ${outsiders?.presentation?.message}`;
    expect(outsiders?.presentation).toBeDefined();
    expect(text).not.toMatch(/\/model|xAI \(|API key|Used for|Admin|could answer now|pick/);
    const franks = await failed();
    expect(franks?.presentation?.message).toMatch(/API key can answer with .*, but it bills per use\./s);
  });

  describe("a picked account whose sign-in no longer works", () => {
    const WORK = "xai:work";
    const HOME = "xai:home";
    const signIn = (displayName: string) => ({
      type: "oauth" as const,
      provider: "xai",
      access: "a",
      refresh: "r",
      expires: Date.now() + HOUR,
      metadata: { displayName },
    });
    const cardFor = async (failed: string, outside = false) => {
      const failure = await walk(
        {
          version: 1,
          profiles: { [WORK]: signIn("Work"), [HOME]: signIn("Home") },
          accountPlace: { [WORK]: "routable", [HOME]: "routable" },
        },
        "xai",
        MODEL,
        async () => {
          throw new FailoverError("OAuth session for xai can no longer be refreshed.", {
            reason: "auth_permanent",
            provider: "xai",
            model: MODEL,
            profileId: failed,
          });
        },
        WORK,
        { outside, unattended: false },
      ).then(
        () => undefined,
        (error: unknown) => error as { presentation?: { title: string; message: string } },
      );
      expect(failure?.presentation).toBeDefined();
      return `${failure?.presentation?.title} ${failure?.presentation?.message}`;
    };

    it("is named on the card, so the person knows which one to reconnect", async () => {
      expect(await cardFor(WORK)).toContain(
        "Work: its sign-in no longer works. Sign in again under Admin → Accounts & Pools.",
      );
    });

    it("isn't named when another account's sign-in failed, nor to someone outside", async () => {
      expect(await cardFor(HOME)).not.toContain("Work");
      expect(await cardFor(WORK, true)).not.toContain("Work");
    });
  });

  it("the same words for a refusal by Other people's use (Dev check step 08)", () => {
    const presented = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-haiku-5-5",
          error: "Claude (Pro) is not used for other people's work. Turn it on in its account window.",
          reason: "no_usable_account",
          code: "not_for_others",
        },
      ],
    });
    expect(presented.message).toBe(
      "Claude (Pro) is not used for other people's work. Turn it on in its account window.",
    );
    expect(`${presented.title} ${presented.message}`).not.toMatch(/reconnect|credentials/i);
  });

  it("a key-only call (harness pins, the protocol proxies) refuses too: the sign-in it can't carry is still placed", async () => {
    const refused = await resolveApiKeyForProvider({
      provider: "xai",
      modelId: MODEL,
      routableFor: "chat",
      apiKeyOnly: true,
      store: franksStore(),
      cfg: {} as never,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(FailoverError);
    expect((refused as FailoverError).code).toBe("only_when_picked");
  });

  it('Used for reads an account off in Arc as used for nothing, never "used automatically"', () => {
    const rows = accountUsedFor({ store: franksStore(), profileId: SIGN_IN }) ?? [];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toMatchObject({ routable: false, why: "not_used_in_arc" });
    }
    const on = accountUsedFor({ store: franksStore({ arcUse: {} }), profileId: SIGN_IN }) ?? [];
    expect(on.find((row) => row.kind === "chat")).toMatchObject({ routable: true });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "a CLI harness's only-when-picked sign-in is not the fallback of a placed key: refused in plain words",
    () => {
      const now = Date.now();
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:me": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: now + HOUR },
          "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
        },
        accountPlace: { "anthropic:me": "not_routable", "anthropic:work": "routable" },
      };
      // The operator's own harness turn: the refusal names the accounts and where to pick (T-1207).
      const choice = runInTurnUseScope({ outside: false, unattended: false }, () =>
        chooseActiveCliProfile({ harness: "claude", provider: "anthropic", store }),
      );
      expect(choice.profileId).toBeUndefined();
      expect(choice.refusal).toContain("only when you pick it");
      // With no turn at all (unknown, judged outside), the reason only: no labels, picker or Used for panel.
      expect(chooseActiveCliProfile({ harness: "claude", provider: "anthropic", store }).refusal).toBe(
        "This model isn't used automatically in this chat.",
      );
      expect(choice.refusal).not.toContain("anthropic:");
      // With the sign-in placed, it serves the harness as before.
      const placed = chooseActiveCliProfile({
        harness: "claude",
        provider: "anthropic",
        store: { ...store, accountPlace: { "anthropic:work": "routable" } },
      });
      expect(placed.profileId).toBe("anthropic:me");
    },
  );

  it("the key-only path (no account candidates in the run) refuses before any key is handed out", async () => {
    const store = franksStore();
    const refused = await resolveApiKeyForProvider({
      provider: "xai",
      modelId: MODEL,
      routableFor: "chat",
      store,
      cfg: {} as never,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(FailoverError);
    expect((refused as FailoverError).code).toBe("only_when_picked");
    expect((refused as FailoverError).message).not.toContain("xai-test");
  });

  it("the same refusal when the placed account is cooling rather than off", async () => {
    const now = Date.now();
    const store = franksStore({
      arcUse: {},
      usageStats: { [SIGN_IN]: { usageCooldownUntil: now + 3 * HOUR, usageCooldownReason: "rate-limit-burst" } },
    });
    const partition = partitionRoutableProfiles({
      store,
      provider: "xai",
      kind: "chat",
      modelId: MODEL,
      order: [KEY],
    });
    expect(partition.routable).toEqual([]);
    expect(partition.onlyWhenPicked?.placed).toEqual([SIGN_IN]);
  });

  it.each([
    { placed: "switched off", store: () => franksStore(), extra: {}, why: "is switched off in Arc" },
    {
      placed: "cooling, on a turn that may pay from the other account only",
      store: () =>
        franksStore({
          arcUse: {},
          usageStats: {
            [SIGN_IN]: { usageCooldownUntil: Date.now() + 3 * HOUR, usageCooldownReason: "rate-limit-burst" },
          },
        }),
      extra: { primaryAllowedProfileIds: [KEY] },
      why: "can't serve this right now",
    },
  ])("a sandboxed session reads the refusal's reason alone, the placed account $placed", async (row) => {
    const run = vi.fn(async () => "served");
    const refusalOf = (sandboxed: boolean) =>
      walk(row.store(), "xai", MODEL, run, undefined, undefined, {
        ...row.extra,
        fallbacksOverride: [],
        sandboxed,
      }).then(
        () => undefined,
        (error: unknown) =>
          error as { attempts?: Array<{ code?: string; error: string }>; presentation?: { message: string } },
      );

    const inSandbox = await refusalOf(true);
    expect(inSandbox?.attempts).toMatchObject([
      { code: "only_when_picked", error: "This model isn't used automatically in this chat." },
    ]);
    expect(inSandbox?.presentation?.message).not.toMatch(/me@|API key|Used for/);

    const operators = await refusalOf(false);
    expect(operators?.attempts).toMatchObject([{ code: "only_when_picked" }]);
    expect(operators?.attempts?.[0]?.error).toContain("me@");
    expect(operators?.attempts?.[0]?.error).toContain(row.why);
    expect(run).not.toHaveBeenCalled();
  });

  it("an allowed model chosen automatically is not served by a free kept-out sibling either", () => {
    const store = franksStore();
    expect(
      onlyWhenPickedRefusal({ store, provider: "xai", kind: "chat", modelId: MODEL, keptOut: [KEY] })?.keptOut,
    ).toEqual([KEY]);
    const partition = partitionRoutableProfiles({
      store,
      provider: "xai",
      kind: "chat",
      modelId: MODEL,
      order: [KEY],
      use: "allowed",
    });
    expect(partition.routable).toEqual([]);
  });

  it("a picked account off in Arc is refused with its own reason, and no other only-when-picked account is asked", async () => {
    const run = vi.fn(async () => "served");
    const bothKept = franksStore({ accountPlace: { [SIGN_IN]: "not_routable", [KEY]: "not_routable" } });
    const failure = await walk(bothKept, "xai", MODEL, run, SIGN_IN).then(
      () => undefined,
      (error: unknown) =>
        error as { attempts?: Array<{ code?: string; error: string }>; presentation?: { message: string } },
    );
    expect(run).not.toHaveBeenCalled();
    expect(failure?.attempts?.[0]).toMatchObject({ code: "not_used_in_arc" });
    expect(failure?.presentation?.message).toContain("you chose not to use this account in Arc");
  });

  it("a picked sign-in that has expired is named on the card, not every account of the provider", async () => {
    const expired = franksStore({
      arcUse: {},
      accountPlace: { [SIGN_IN]: "not_routable", [KEY]: "not_routable" },
    });
    expired.profiles[SIGN_IN] = { type: "token", provider: "xai", token: "test-expired", expires: 1 }; // secret-scan-ok
    const run = vi.fn(async () => "served");
    const failure = await walk(expired, "xai", MODEL, run, SIGN_IN).then(
      () => undefined,
      (error: unknown) => error as { presentation?: { title: string; message: string } },
    );
    expect(run).not.toHaveBeenCalled();
    expect(failure?.presentation?.title).toMatch(/can't answer right now$/);
    expect(failure?.presentation?.message).toContain("its sign-in no longer works");
    expect(failure?.presentation?.message).not.toContain("Every account");
  });

  it("a picked account that doesn't offer the model is named on the card, not every account of the provider", async () => {
    await recordAccountModelList("xai", SIGN_IN, { models: [], fetchedAt: 1 });
    const bothKept = franksStore({
      arcUse: {},
      accountPlace: { [SIGN_IN]: "not_routable", [KEY]: "not_routable" },
    });
    const run = vi.fn(async () => "served");
    const failure = await walk(bothKept, "xai", MODEL, run, SIGN_IN).then(
      () => undefined,
      (error: unknown) =>
        error as { attempts?: Array<{ code?: string }>; presentation?: { title: string; message: string } },
    );
    expect(run).not.toHaveBeenCalled();
    expect(failure?.attempts?.[0]).toMatchObject({ code: "model_not_offered" });
    expect(failure?.presentation?.title).toMatch(/can't answer right now$/);
    expect(failure?.presentation?.message).toMatch(/^me@: [^.]*doesn't offer this model on this account\./);
    expect(failure?.presentation?.message).not.toContain("Every account");
  });

  it("a sandboxed session reads why the picked account can't be used without the account's name", async () => {
    const inTurn = { outside: false, unattended: false };
    const run = vi.fn(async () => "served");
    const reasonOf = (store: AuthProfileStore, sandboxed: boolean) =>
      walk(store, "xai", MODEL, run, SIGN_IN, inTurn, { sandboxed }).then(
        () => undefined,
        (error: unknown) => (error as { attempts?: Array<{ code?: string; error: string }> }).attempts?.[0],
      );
    const off = franksStore({ accountPlace: { [SIGN_IN]: "not_routable", [KEY]: "not_routable" } });
    const operators = await reasonOf(off, false);
    const inSandbox = await reasonOf(off, true);
    expect(operators).toMatchObject({ code: "not_used_in_arc", error: expect.stringContaining("me@") });
    expect(inSandbox?.code).toBe("not_used_in_arc");
    expect(inSandbox?.error).not.toContain("me@");
    expect(run).not.toHaveBeenCalled();
  });

  it("a picked account off in Arc gives way to one that is on for Chat", async () => {
    const placed = franksStore({ accountPlace: { [SIGN_IN]: "not_routable", [KEY]: "routable" } });
    expect((await walk(placed, "xai", MODEL, async () => "served", SIGN_IN)).result).toBe("served");
  });

  it("the explicit @profile pin of the key is served by the key", async () => {
    const tried: string[] = [];
    const result = await walk(
      franksStore(),
      "xai",
      MODEL,
      async (provider, model) => {
        tried.push(`${provider}/${model}`);
        return "served";
      },
      KEY,
    );
    expect(result.result).toBe("served");
    expect(tried).toEqual([`xai/${MODEL}`]);
  });

  it("the provider's only way in: a model picked on a provider whose only account is only when picked is served", async () => {
    const tried: string[] = [];
    const result = await walk(keyOnlyStore(), "openrouter", "anthropic/claude-sonnet-5.5", async (provider, model) => {
      tried.push(`${provider}/${model}`);
      return "served";
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["openrouter/anthropic/claude-sonnet-5.5"]);
    expect(
      partitionRoutableProfiles({
        store: keyOnlyStore(),
        provider: "openrouter",
        kind: "chat",
        order: ["openrouter:default"],
      }).routable,
    ).toEqual(["openrouter:default"]);
  });

  it("a key the operator said yes to for chat is placed, not only when picked: it serves", () => {
    const store = franksStore({ accountPlace: { [KEY]: "routable" } });
    expect(
      partitionRoutableProfiles({ store, provider: "xai", kind: "chat", modelId: MODEL, order: [KEY] }).routable,
    ).toEqual([KEY]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "names unlabelled accounts in plain words (provider + kind), never a raw UUID, :default, or email",
    async () => {
      const now = Date.now();
      const uuidProfile = "anthropic:5eed0002-7e57-4a22-8b0b-c0ffee000002";
      const apiKeyStore: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: now + HOUR,
            email: "owner@example.com",
          },
          [uuidProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "sk-ant-test", // secret-scan-ok
            email: "billing@example.com",
          },
        },
        order: { anthropic: ["anthropic:default", uuidProfile] },
        accountPlace: { [uuidProfile]: "not_routable" },
        arcUse: {
          "anthropic:default": { allowed: false, by: "operator", at: new Date(now - HOUR).toISOString() },
        },
      };
      const apiFailure = await walk(apiKeyStore, "anthropic", "claude-haiku-5-5", async () => "served").then(
        () => undefined,
        (error: unknown) => error as { attempts?: Array<{ error: string }>; presentation?: { message: string } },
      );
      const refusalText = apiFailure?.attempts?.[0]?.error ?? "";
      expect(refusalText).toContain("Claude (sign-in) is switched off in Arc.");
      expect(refusalText).toContain("Claude (API key) is used for chat only when you pick it");
      expect(refusalText).toContain("switch Chat on in its Used for panel under Admin → Accounts & Pools");
      expect(refusalText).not.toContain("model picker");
      expect(refusalText).not.toContain("5eed0002");
      expect(refusalText).not.toContain("(default)");
      expect(refusalText).not.toContain("owner@example.com");
      expect(refusalText).not.toContain("billing@example.com");

      // Two unlabelled sign-ins (UUID suffix on the kept-out sign-in): neither refusal nor card leaks UUID/email/default.
      const signInStore: AuthProfileStore = {
        ...apiKeyStore,
        profiles: {
          ...apiKeyStore.profiles,
          [uuidProfile]: {
            type: "oauth",
            provider: "anthropic",
            access: "a2",
            refresh: "r2",
            expires: now + HOUR,
            email: "second@example.com",
          },
        },
      };
      const signInFailure = await walk(signInStore, "anthropic", "claude-haiku-5-5", async () => "served").then(
        () => undefined,
        (error: unknown) => error as { attempts?: Array<{ error: string }>; presentation?: { message: string } },
      );
      const signInRefusal = signInFailure?.attempts?.[0]?.error ?? "";
      expect(signInRefusal).toContain("Claude (sign-in) is switched off in Arc.");
      expect(signInRefusal).toContain("Claude (sign-in) is used for chat only when you pick it");
      expect(signInRefusal).toContain("switch Chat on in its Used for panel under Admin → Accounts & Pools");
      expect(signInRefusal).not.toContain("model picker");
      expect(signInRefusal).not.toContain("5eed0002");
      expect(signInRefusal).not.toContain("(default)");
      expect(signInRefusal).not.toContain("owner@example.com");
      expect(signInRefusal).not.toContain("second@example.com");
      const signInMessage = signInFailure?.presentation?.message ?? "";
      expect(signInMessage).toContain("used for chat only when you pick it");
      // Nobody has said that usage past this plan bills, so the card doesn't.
      expect(signInMessage).not.toContain("bills per use");
      expect(signInMessage).not.toContain("Claude (5eed0002");
      expect(signInMessage).not.toContain("(default)");
      expect(signInMessage).not.toContain("owner@example.com");
      expect(signInMessage).not.toContain("second@example.com");
    },
  );
});
