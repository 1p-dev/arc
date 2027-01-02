import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../model-catalog.runtime.js", () => ({ loadModelCatalog: vi.fn(async () => []) }));

import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import type { FailoverReason } from "../../canon/reason-policy.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { FailoverError } from "../failover-error.js";
import { loadModelCatalog } from "../model-catalog.runtime.js";
import {
  isModelFallbackFailureError,
  type ModelFallbackFailureError,
  serializeOwnersModelFailure,
} from "../model-fallback-failure.js";
import { runWithModelFallback } from "../model-fallback.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { markRouteModelUnavailable, primeRouterCatalog } from "../routing/router.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "../test-helpers/model-fallback-config-fixture.js";
import { noteTurnRunStarts, watchTurnAttempt } from "./turn-acted.js";

// The walk itself, over a stored account list and pool: what the owner's card says when no account answers.

const HOUR = 60 * 60 * 1000;
const PROVIDER = "openai-codex";
const ASKED = "gpt-6.3-astra";
const OTHER = "gpt-6.2-astra";
const PERSONAL = "openai-codex:personal";
const WORK = "openai-codex:work";
const OLD = "openai-codex:old";
const KEY = "openai:key";
const RUN = "run-no-answer";

const signIn = (displayName: string) => ({
  type: "oauth" as const,
  provider: PROVIDER,
  access: "a",
  refresh: "r",
  expires: Date.now() + 24 * HOUR,
  metadata: { displayName },
});

function accounts(ids: string[], extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const all: AuthProfileStore["profiles"] = {
    [PERSONAL]: signIn("Personal"),
    [WORK]: signIn("Work"),
    [OLD]: signIn("Old laptop"),
    [KEY]: {
      type: "api_key",
      provider: "openai",
      key: "sk-test", // secret-scan-ok: inert fixture
      metadata: { displayName: "Spare" },
    },
  };
  return {
    version: 1,
    profiles: Object.fromEntries(ids.map((id) => [id, all[id]])),
    accountPlace: Object.fromEntries(ids.map((id) => [id, id === KEY ? "not_routable" : "routable"])),
    ...extra,
  } as AuthProfileStore;
}

const weekly = (until: number) => ({ usageCooldownUntil: until, usageCooldownReason: "weekly-limit" });

async function primeModels(): Promise<void> {
  const row = (provider: string, id: string, power: number) => ({
    id,
    name: id,
    provider,
    capabilities: { agentic: "native" },
    grades: { provider: { power, speed: 4 } },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    releasedAt: "2026-12-01",
  });
  vi.mocked(loadModelCatalog).mockResolvedValueOnce([row(PROVIDER, ASKED, 10), row(PROVIDER, OTHER, 9)] as never);
  await primeRouterCatalog();
}

type Turn = {
  store: AuthProfileStore;
  pool: string[];
  reason?: FailoverReason;
  outside?: boolean;
  unattended?: boolean;
  error?: string;
  sandboxed?: boolean;
  namedProfileId?: string;
  failedOn?: string;
  /** Models the provider has said it doesn't have. */
  gone?: string[];
  /** What the turn did before it failed. */
  acted?: boolean;
};

async function failedTurn(turn: Turn): Promise<ModelFallbackFailureError> {
  return await withStateDirEnv("no-answer-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(turn.store, agentDir);
    const cfg = makeModelFallbackCfg({
      agents: { defaults: { model: { primary: `${PROVIDER}/${ASKED}` } } },
    } as never);
    writeAccountPool({
      id: "default",
      name: "Shop",
      isDefault: true,
      accountOrder: turn.pool,
      strategy: { kind: "inherit" },
    });
    await primeModels();
    for (const model of turn.gone ?? []) {
      markRouteModelUnavailable(PROVIDER, model);
    }
    const failure: unknown = await runWithModelFallback({
      cfg,
      provider: PROVIDER,
      model: ASKED,
      agentDir,
      runId: RUN,
      poolId: "default",
      pickedModel: true,
      fallbacksOverride: [],
      ownMessage: true,
      turnContext: { outside: turn.outside === true, unattended: turn.unattended === true },
      ...(turn.sandboxed ? { sandboxed: true } : {}),
      ...(turn.namedProfileId ? { namedProfileId: turn.namedProfileId } : {}),
      run: async (provider, model) => {
        noteTurnRunStarts(RUN, false);
        if (turn.acted !== undefined) {
          watchTurnAttempt(RUN).ended(turn.acted);
        }
        throw new FailoverError(turn.error ?? "the provider said no", {
          reason: turn.reason ?? "rate_limit",
          provider,
          model,
          ...(turn.failedOn ? { profileId: turn.failedOn } : {}),
        });
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!isModelFallbackFailureError(failure)) {
      throw new Error("the turn should have ended with a failure card");
    }
    return failure;
  });
}

describe("the card of a turn no account could answer", () => {
  beforeEach(() => {
    clearModelAccountRefusals();
    setProviderExtensionInstalledStateResolver(() => "installed");
  });
  afterEach(() => {
    clearModelAccountRefusals();
    setProviderExtensionInstalledStateResolver(undefined);
    resetModelFallbackFixture();
  });

  const resetAt = Date.now() + 72 * HOUR;
  const threeReasons = (): Turn => {
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: ASKED, profileId: PERSONAL });
    return {
      store: accounts([PERSONAL, WORK, OLD, KEY], {
        usageStats: { [WORK]: weekly(resetAt), [OLD]: weekly(Date.now() - HOUR) },
        operatorDisabled: { [OLD]: { setAt: Date.now() } },
      }),
      pool: [PERSONAL, WORK, OLD, KEY],
      acted: false,
    };
  };

  it("gives each account its own reason and time, and leads with a model one of them can serve now", async () => {
    const { presentation } = await failedTurn(threeReasons());
    const card = presentation.noAnswer;
    expect(card?.accounts).toMatchObject([
      { name: "Work", reason: "usage_limit", limit: "weekly", scope: "account", resetAt },
      { name: "Personal", provider: "OpenAI", product: "ChatGPT", reason: "model_not_offered", profileId: PERSONAL },
      { name: "Old laptop", reason: "turned_off", setByOwner: true, fix: "open_account" },
    ]);
    expect(card?.accounts[1]).not.toHaveProperty("resetAt");
    expect(card?.use).toMatchObject({ ref: `${PROVIDER}/${OTHER}`, account: "Personal", profileId: PERSONAL });
    expect(card?.use?.bill).not.toBe("bills");
    expect(card).not.toHaveProperty("paid");
    expect(card).not.toHaveProperty("again");
    expect(card).toMatchObject({ mayHaveActed: false, ownMessage: true });
  });

  it("never suggests a model the provider has said it doesn't have", async () => {
    const { presentation } = await failedTurn({ ...threeReasons(), gone: [OTHER] });
    expect(presentation.noAnswer?.use?.ref).not.toBe(`${PROVIDER}/${OTHER}`);
  });

  it("offers no second try on an account Arc has just rested for the model", async () => {
    const { presentation } = await failedTurn({
      store: accounts([WORK], {
        usageStats: { [WORK]: { modelCooldowns: { [ASKED]: { until: Date.now() + HOUR, reason: "rate_limit" } } } },
      }),
      pool: [WORK],
      failedOn: WORK,
      error: "rate limited",
      acted: false,
    });
    expect(presentation.noAnswer?.accounts).toMatchObject([{ name: "Work", scope: "model" }]);
    expect(presentation.noAnswer).not.toHaveProperty("again");
  });

  it("says the same in plain text, with no command and no list of other providers", async () => {
    const { presentation } = await failedTurn(threeReasons());
    expect(presentation.title).toMatch(/can't answer right now$/);
    expect(presentation.message).toMatch(/Work: weekly limit reached, back on \d{4}-\d\d-\d\d at \d\d:\d\d UTC\./);
    expect(presentation.message).toContain("Personal: OpenAI doesn't offer this model on this account.");
    expect(presentation.message).toContain("can answer now: pick it for this chat, then send your message again.");
    expect(presentation.message).not.toContain("with Personal");
    expect(presentation.message).not.toMatch(/\/model|connected provider|model chain|Old laptop|Spare/);
    expect(presentation.resetAt).toBe(resetAt);
    // What the queue and the transport act on is the walk's own reason.
    expect(presentation.reason).toBe("rate_limit");
  });

  it("offers a key that bills only when nothing else can answer, and apart from the step it leads with", async () => {
    const { presentation } = await failedTurn({
      store: accounts([WORK, KEY], { usageStats: { [WORK]: weekly(resetAt) } }),
      pool: [WORK, KEY],
      acted: false,
    });
    expect(presentation.noAnswer).not.toHaveProperty("use");
    expect(presentation.noAnswer?.paid).toMatchObject({ account: "Spare", profileId: KEY, bill: "bills" });
    expect(presentation.message).toMatch(
      /Spare can answer with .*, but it bills per use\. If you pick it, this chat stays on it until you choose another model\./,
    );
    expect(presentation.message).toContain("bills per use");
  });

  it("names and offers no account outside the chat's pool", async () => {
    const { presentation } = await failedTurn({
      store: accounts([PERSONAL, WORK, KEY], { usageStats: { [WORK]: weekly(resetAt) } }),
      pool: [WORK],
      acted: false,
    });
    expect(presentation.noAnswer?.accounts.map(({ name }) => name)).toEqual(["Work"]);
    expect(presentation.noAnswer).not.toHaveProperty("use");
    expect(presentation.noAnswer).not.toHaveProperty("paid");
    expect(JSON.stringify(presentation.noAnswer)).not.toMatch(/Personal|Spare/);
  });

  it.each([{ acted: true }, { acted: undefined }])(
    "tells the person to check first when the turn may have done something ($acted)",
    async ({ acted }) => {
      const turn = threeReasons();
      const run = await failedTurn({ ...turn, acted });
      // A run that never began an attempt did nothing.
      expect(run.presentation.noAnswer?.mayHaveActed).toBe(acted === true);
      if (acted) {
        expect(run.presentation.title).toMatch(/stopped before it finished$/);
        expect(run.presentation.message).toContain("Check what's already done before you try again.");
      }
    },
  );

  it("offers the same model once more after an error nobody can read, and no other step", async () => {
    const { presentation } = await failedTurn({
      store: accounts([WORK, KEY]),
      pool: [WORK, KEY],
      reason: "unknown",
      failedOn: WORK,
      acted: false,
    });
    expect(presentation.noAnswer?.accounts).toMatchObject([{ name: "Work", reason: "unknown" }]);
    expect(presentation.noAnswer?.again).toMatchObject({ ref: `${PROVIDER}/${ASKED}`, profileId: WORK });
    expect(presentation.noAnswer).not.toHaveProperty("use");
    expect(presentation.noAnswer).not.toHaveProperty("paid");
  });

  it("counts a ChatGPT account behind a router set to pay per use as one that bills", async () => {
    const routed = "openai-codex:via:cliproxy:a1";
    const store = accounts([]);
    store.profiles[routed] = {
      type: "api_key",
      provider: PROVIDER,
      key: "sample-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedKinds: ["chat"],
      servedModels: [ASKED, OTHER],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "r1", label: "Router" },
      metadata: { displayName: "Routed" },
    };
    store.accountPlace = { [routed]: "routable" };
    const card = async () =>
      (await failedTurn({ store, pool: [routed], reason: "unknown", failedOn: routed, acted: false })).presentation
        .noAnswer;
    expect((await card())?.again).toMatchObject({ profileId: routed, bill: "may_bill" });
    store.ownerBilling = {
      [routed]: { default: { mode: "pay_per_use", at: "2026-12-01T00:00:00.000Z", by: "operator" } },
    };
    expect((await card())?.again).toMatchObject({ profileId: routed, bill: "bills", billing: "pay_per_use" });
  });

  it("tells two accounts of one name apart", async () => {
    const store = accounts([PERSONAL, WORK], { usageStats: { [WORK]: weekly(resetAt), [PERSONAL]: weekly(resetAt) } });
    store.profiles[PERSONAL] = signIn("Work");
    const { presentation } = await failedTurn({ store, pool: [PERSONAL, WORK] });
    const names = presentation.noAnswer?.accounts.map(({ name }) => name) ?? [];
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  it("names the account of a step apart from another one without a name", async () => {
    for (const profileId of [PERSONAL, WORK]) {
      noteModelRefusedByAccount({ provider: PROVIDER, modelId: ASKED, profileId });
    }
    const store = accounts([PERSONAL, WORK]);
    for (const id of [PERSONAL, WORK]) {
      const { metadata: _name, ...nameless } = signIn("");
      store.profiles[id] = nameless;
    }
    const { presentation } = await failedTurn({ store, pool: [PERSONAL, WORK] });
    expect(presentation.noAnswer?.use).toMatchObject({ profileId: PERSONAL, account: "ChatGPT (personal) account" });
  });

  it("blames no account for an overloaded provider", async () => {
    const { presentation } = await failedTurn({
      store: accounts([WORK]),
      pool: [WORK],
      reason: "overloaded",
      failedOn: WORK,
      acted: false,
    });
    expect(presentation.noAnswer).toMatchObject({ accounts: [], cause: { reason: "overloaded", provider: "OpenAI" } });
    expect(presentation.noAnswer?.again).toMatchObject({ profileId: WORK });
    expect(presentation.message).toContain("OpenAI couldn't take the message right now.");
  });

  it("tells somebody outside nothing of the accounts, and the owner's own card everything but a message to answer", async () => {
    const turn = threeReasons();
    const on = { allowed: true, by: "operator", at: "2026-01-01T00:00:00.000Z" };
    turn.store.othersUse = { [PERSONAL]: on, [WORK]: on, [OLD]: on };
    const failure = await failedTurn({ ...turn, outside: true });
    const outside = failure.presentation;
    expect(outside.noAnswer).toBeUndefined();
    expect(`${outside.title} ${outside.message} ${outside.why}`).not.toMatch(/Work|Personal|Old laptop|Spare|Shop/);
    const owners = serializeOwnersModelFailure(failure);
    expect(owners.noAnswer?.accounts[0]).toMatchObject({ name: "Work", reason: "usage_limit" });
    expect(owners.noAnswer?.ownMessage).toBe(false);
  });

  it.each([{ outside: false }, { outside: true }])(
    "names no account and no step for a sandboxed agent's chat (outside: $outside)",
    async ({ outside }) => {
      const failure = await failedTurn({ ...threeReasons(), sandboxed: true, outside });
      // Such a chat counts as outside, so only its owner's own card has lines, by id.
      expect(failure.presentation.noAnswer === undefined).toBe(outside);
      const owners = serializeOwnersModelFailure(failure);
      for (const step of ["use", "again", "paid"]) {
        expect(owners.noAnswer).not.toHaveProperty(step);
      }
      const said = JSON.stringify([owners.noAnswer, owners.message, failure.presentation.message]);
      expect(said).not.toMatch(/Work|Personal|Old laptop|Spare|Shop|openai-codex:(?:work|personal|old)/);
    },
  );

  it("uses generic provider attempt copy in walkModelFallback attempts and rawError for sandboxed chats", async () => {
    const store = accounts([WORK]);
    store.othersUse = { [WORK]: { allowed: true, by: "operator", at: "2026-01-01T00:00:00.000Z" } };
    const rawEmail = "robin@example.com";
    for (const outside of [false, true]) {
      const failure = await failedTurn({
        store,
        pool: [WORK],
        reason: "rate_limit",
        failedOn: WORK,
        error: `429 usage limit reached for ${rawEmail} (Work)`,
        sandboxed: true,
        outside,
      });
      expect(failure.presentation.attempts[0]?.error).toBe("The request to ChatGPT failed.");
      expect(failure.message).not.toContain(rawEmail);
      expect(JSON.stringify(failure.presentation)).not.toContain(rawEmail);
      expect(JSON.stringify(serializeOwnersModelFailure(failure))).not.toContain(rawEmail);
    }
  });

  it("omits router key-rejection names, picked account names, routing rule ids, and raw extension errors in sandboxed presentations", async () => {
    const { createModelFallbackFailureError, genericProviderAttemptError } =
      await import("../model-fallback-failure.js");
    const { EXTENSION_NOT_INSTALLED_ERROR_CODE } = await import("../auth-profiles/extension-ready.js");
    expect(genericProviderAttemptError(undefined)).toBe("The provider request failed.");
    const failure = createModelFallbackFailureError({
      message: "The request to OpenAI failed.",
      sanitizeAttemptErrors: true,
      poolHint: { outside: true },
      ruleId: "telegram",
      ownersNoAnswer: {
        card: { accounts: [], mayHaveActed: false, ownMessage: false },
        words: { title: "No model answered", message: "Every configured provider is rate-limited." },
      },
      attempts: [
        {
          provider: "openai",
          model: "gpt-5",
          error: "CLIProxyAPI rejected robin@example.com on Work",
          reason: "rate_limit",
          keyRejectedBy: ["CLIProxyAPI"],
          namedAccount: "Work",
          namedAccountReason: "auth_permanent",
        },
      ],
    });
    const serialized = JSON.stringify(failure.presentation);
    expect(serialized).not.toContain("CLIProxyAPI");
    expect(serialized).not.toContain("robin@example.com");
    expect(serialized).not.toContain("Work");
    expect(serialized).not.toContain('routing rule "telegram"');
    expect(serializeOwnersModelFailure(failure).message).toContain('routing rule "telegram"');

    const extFailure = createModelFallbackFailureError({
      message: "The request to OpenAI failed.",
      sanitizeAttemptErrors: true,
      attempts: [
        {
          provider: "openai",
          model: "gpt-5",
          code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
          error: "Extension missing for account robin@example.com on CLIProxyAPI",
          reason: "auth",
        },
      ],
    });
    expect(extFailure.presentation.message).toBe("The request to OpenAI failed.");
    expect(extFailure.presentation.why).toBe("The request to OpenAI failed.");
    expect(JSON.stringify(extFailure.presentation)).not.toContain("robin@example.com");
    expect(JSON.stringify(extFailure.presentation)).not.toContain("CLIProxyAPI");
  });

  it("keeps Arc's own sentence in a sandboxed chat when the picked account doesn't offer the model", async () => {
    const { createModelFallbackFailureError } = await import("../model-fallback-failure.js");
    const { presentation } = createModelFallbackFailureError({
      message: "This account doesn't offer this model.",
      sanitizeAttemptErrors: true,
      attempts: [
        {
          provider: "openai",
          model: "gpt-5",
          code: "model_not_offered",
          error: "This account doesn't offer this model.",
          reason: "no_usable_account",
        },
      ],
    });
    expect(presentation.title).toBe("The picked account doesn't offer this model");
    expect(presentation.message).toBe("This account doesn't offer this model.");
  });

  it("doesn't call a passing throttle a limit of the account's", async () => {
    const { presentation } = await failedTurn({
      store: accounts([WORK]),
      pool: [WORK],
      failedOn: WORK,
      error: "Server is temporarily limiting requests (not your usage limit)",
      acted: false,
    });
    expect(presentation.noAnswer).toMatchObject({ accounts: [], cause: { reason: "overloaded" } });
  });

  it("offers no way that bills while another ready account can answer without a bill", async () => {
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: ASKED, profileId: PERSONAL });
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: ASKED, profileId: WORK });
    const store = accounts([WORK, PERSONAL, KEY], {
      accountYes: { [WORK]: { chat: { by: "operator", at: 1, via: "page", phrase: "plan_can_cost_extra" } } },
    } as Partial<AuthProfileStore>);
    store.profiles[WORK] = {
      ...signIn("Work"),
      metadata: { displayName: "Work", paidExtra: "on" },
    };
    const { presentation } = await failedTurn({ store, pool: [WORK, PERSONAL, KEY], acted: false });
    expect(presentation.noAnswer?.use).toMatchObject({ profileId: PERSONAL });
    expect(presentation.noAnswer).not.toHaveProperty("paid");
  });

  it("keeps names out of the words of a turn nobody watches", async () => {
    const { presentation } = await failedTurn({ ...threeReasons(), unattended: true });
    expect(presentation.noAnswer?.accounts[0]).toMatchObject({ name: "Work" });
    expect(presentation.message).not.toMatch(/Work|Personal|Spare/);
  });
});
