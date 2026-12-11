/**
 * #836: the judge honours an account the operator switched off. Which account
 * a judgement call uses is the rule chat dispatch uses (selectAuthProfile over
 * the canon availability verdict), read from the real auth store here; the
 * judge's order on top of it runs on test seams. Fixture provider ids only.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { decideOneCallModel } from "../agents/one-call-model.js";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import { kindsServedByAccount } from "../catalog/provider-offers.js";
import {
  judge,
  judgementAccountFor,
  judgementKindOrder,
  productionDeps,
  resolveJudgementTarget,
  type JudgeServiceDeps,
  type JudgementAccount,
} from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

/** The one-call gate's refusal for a decision model an agent names, or undefined when the call goes. */
async function agentNamedDecisionModelRefusal(model: string | undefined, deps: JudgeServiceDeps) {
  if (!model) {
    return undefined;
  }
  const answer = await decideOneCallModel({
    kind: "judgement",
    named: model,
    order: judgementKindOrder(deps),
    caller: {},
    ...(deps.accountFacts ? { account: deps.accountFacts } : {}),
  });
  return answer.go ? undefined : answer.message;
}

const LEAD = "player-one-fixture-judge-a";
const OTHER = "player-one-fixture-judge-b";

describe("the account a judgement call uses (the chat dispatch rule, on the real store)", () => {
  let root: string;
  let agentDir: string;
  let previousSingleStore: string | undefined;

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, ...store }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-accounts-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const account = (id: string) => ({ type: "api_key", provider: LEAD, key: `fixture-key-${id}` });

  it("uses the provider's account while it can serve", () => {
    writeAuthStore({ profiles: { [`${LEAD}:default`]: account("default") } });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: true, profileId: `${LEAD}:default` });
  });

  it("never uses an account the operator switched off, for a while or for good", () => {
    const now = Date.now();
    writeAuthStore({
      profiles: { [`${LEAD}:default`]: account("default") },
      operatorDisabled: { [`${LEAD}:default`]: { setAt: now - 1_000, until: now + 3_600_000 } },
    });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: false, reason: "accounts-off" });

    writeAuthStore({
      profiles: { [`${LEAD}:default`]: account("default") },
      operatorDisabled: { [`${LEAD}:default`]: { setAt: now - 1_000 } },
    });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: false, reason: "accounts-off" });
  });

  it("serves again once a timed switch-off has run out", () => {
    const now = Date.now();
    writeAuthStore({
      profiles: { [`${LEAD}:default`]: account("default") },
      operatorDisabled: { [`${LEAD}:default`]: { setAt: now - 10_000, until: now - 1 } },
    });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: true, profileId: `${LEAD}:default` });
  });

  it("uses a sibling account the operator left on", () => {
    writeAuthStore({
      profiles: { [`${LEAD}:default`]: account("default"), [`${LEAD}:second`]: account("second") },
      operatorDisabled: { [`${LEAD}:default`]: { setAt: Date.now() - 1_000 } },
    });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: true, profileId: `${LEAD}:second` });
  });

  it("says when no account can serve for a reason other than the operator's", () => {
    writeAuthStore({
      profiles: { [`${LEAD}:default`]: account("default") },
      usageStats: { [`${LEAD}:default`]: { cooldownUntil: Date.now() + 60_000, errorCount: 1 } },
    });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: false, reason: "accounts-unavailable" });
  });

  it("knows nothing against a provider with no stored account", () => {
    writeAuthStore({ profiles: {} });
    expect(judgementAccountFor(LEAD, { agentDir })).toEqual({ usable: true });
  });

  // Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice. The order, the account and its
  // key are production's, read from the store written here; the adapters are fakes, so nothing is called.
  describe("a key kept out of decisions", () => {
    // A catalogue provider whose key serves decisions, so its place for them is read; LEAD is a fixture with none.
    const DECIDER =
      curatedProviderIds().find((provider) =>
        kindsServedByAccount({ provider, signIn: false }).includes("judgement"),
      ) ?? "";
    const DECIDER_ROW = `${DECIDER}/decider-lead`;
    const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
    const state = { text: "I want my money back." };
    const key = (provider: string, id: string) => ({ type: "api_key", provider, key: `fixture-key-${id}` }); // secret-scan-ok: inert fixture
    const keptOut = (...profileIds: string[]) =>
      Object.fromEntries(profileIds.map((profileId) => [profileId, { places: { judgement: "not_routable" } }]));

    /** An adapter that answers at once and records the key it was handed. */
    function fakeAdapter(provider: string) {
      const ask = vi.fn(async (request: { model: string; apiKey: string }) => ({
        model: request.model,
        answers: { refund: { type: "noul" as const, noul: 0.9 } },
      }));
      return { provider, supports: ["choice", "score", "noul"], judge: ask } satisfies JudgementAdapter;
    }
    type FakeAdapter = ReturnType<typeof fakeAdapter>;

    function decisionDeps(adapters: JudgementAdapter[], overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
      const chain = [DECIDER_ROW, `${LEAD}/judge-a-lead`];
      return {
        ...productionDeps({ agentDir }),
        chain: () => chain,
        native: () => chain,
        optIns: () => [],
        offered: () => [],
        adapters,
        isConnected: () => true,
        isSwitchedOff: () => false,
        kindLists: () => ({ routable: [], notRoutable: [] }),
        providerOrder: () => [],
        ignored: () => new Set(),
        sleep: async () => {},
        now: () => 0,
        ...overrides,
      };
    }

    /** The key a fake adapter was called with. */
    const keyUsed = (adapter: FakeAdapter) => adapter.judge.mock.calls[0]?.[0]?.apiKey;

    it("is never chosen automatically: its provider is in the lower list, and the next row answers", async () => {
      expect(DECIDER).not.toBe("");
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider"), [`${LEAD}:default`]: key(LEAD, "lead") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const decider = fakeAdapter(DECIDER);
      const lead = fakeAdapter(LEAD);
      const deps = decisionDeps([decider, lead]);
      expect(judgementKindOrder(deps).notRoutable.find((entry) => entry.row.key === DECIDER_ROW)).toMatchObject({
        kept: { drop: "account_not_routable" },
        decidedBy: "account",
      });
      expect(resolveJudgementTarget({}, deps)).toEqual({ provider: LEAD, model: "judge-a-lead" });
      await expect(judge({ state, questions }, deps)).resolves.toMatchObject({ provider: LEAD });
      expect(decider.judge).not.toHaveBeenCalled();
    });

    it("leaves its provider in the list while another key is on, and the call runs on the key that is on", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "off"), [`${DECIDER}:second`]: key(DECIDER, "on") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const decider = fakeAdapter(DECIDER);
      await expect(judge({ state, questions }, decisionDeps([decider, fakeAdapter(LEAD)]))).resolves.toMatchObject({
        provider: DECIDER,
      });
      expect(keyUsed(decider)).toBe("fixture-key-on");
    });

    it("never serves a helper job's pin of the list's own pick, and the job is told why", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const decider = fakeAdapter(DECIDER);
      const refusal = judge({ state, questions, model: DECIDER_ROW, automatic: true }, decisionDeps([decider]));
      await expect(refusal).rejects.toMatchObject({ kind: "account" });
      expect(decider.judge).not.toHaveBeenCalled();
    });

    it("still serves a call that names the model, on purpose: the pick is the consent for that call", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const named = fakeAdapter(DECIDER);
      const allowedList = { kindLists: () => ({ routable: [], notRoutable: [], allowed: [DECIDER_ROW] }) };
      await expect(
        judge({ state, questions, model: DECIDER_ROW }, decisionDeps([named], allowedList)),
      ).resolves.toMatchObject({ provider: DECIDER });
      expect(keyUsed(named)).toBe("fixture-key-decider");
    });

    // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. mai
    // had a model allowed ("Use automatically") on a key never allowed for its kind; the model's switch is not that yes.
    it("never picks a model the operator allowed while its key bills and was never allowed for decisions", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider"), [`${LEAD}:default`]: key(LEAD, "lead") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const allowed = fakeAdapter(DECIDER);
      const deps = decisionDeps([allowed, fakeAdapter(LEAD)], {
        kindLists: () => ({ routable: [], notRoutable: [], allowed: [DECIDER_ROW] }),
      });
      expect(judgementKindOrder(deps).notRoutable.find((entry) => entry.row.key === DECIDER_ROW)).toMatchObject({
        decidedBy: "account",
        switch: "always",
        needsOk: true,
      });
      expect(resolveJudgementTarget({}, deps)).toEqual({ provider: LEAD, model: "judge-a-lead" });
      await expect(judge({ state, questions }, deps)).resolves.toMatchObject({ provider: LEAD });
      expect(allowed.judge).not.toHaveBeenCalled();
      // A helper job's pin of it (chosen by itself) is refused too: the switch alone is not the yes.
      const pinned = judge({ state, questions, model: DECIDER_ROW, automatic: true }, deps);
      await expect(pinned).rejects.toMatchObject({ kind: "account" });
      expect(allowed.judge).not.toHaveBeenCalled();
    });

    // The coordinator's ruling (2026-11-16): an agent naming a model is not the operator's yes.
    it("refuses an agent's call that names a model held for the operator's OK, pointing to use_for", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider"), [`${LEAD}:default`]: key(LEAD, "lead") },
        accountKindPlaces: keptOut(`${DECIDER}:default`),
      });
      const deps = decisionDeps([fakeAdapter(DECIDER), fakeAdapter(LEAD)], {
        kindLists: () => ({ routable: [], notRoutable: [], allowed: [DECIDER_ROW] }),
      });
      const refusal = await agentNamedDecisionModelRefusal(DECIDER_ROW, deps);
      expect(refusal).toContain("waits for the operator's OK for decisions");
      expect(refusal).toContain(`profileId="${DECIDER}:default"`);
      // A model that is not held, and a call that names none, are not refused here.
      expect(await agentNamedDecisionModelRefusal(`${LEAD}/judge-a-lead`, deps)).toBeUndefined();
      expect(await agentNamedDecisionModelRefusal(undefined, deps)).toBeUndefined();
      // Allowed for decisions, the same model is not held (read again: a deps reads its store once).
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider") },
        accountKindPlaces: { [`${DECIDER}:default`]: { places: { judgement: "routable" } } },
      });
      const placed = decisionDeps([fakeAdapter(DECIDER)], {
        kindLists: () => ({ routable: [], notRoutable: [], allowed: [DECIDER_ROW] }),
      });
      expect(await agentNamedDecisionModelRefusal(DECIDER_ROW, placed)).toBeUndefined();
    });

    it("picks the allowed model once its key is allowed for decisions", async () => {
      writeAuthStore({
        profiles: { [`${DECIDER}:default`]: key(DECIDER, "decider"), [`${LEAD}:default`]: key(LEAD, "lead") },
        accountKindPlaces: { [`${DECIDER}:default`]: { places: { judgement: "routable" } } },
      });
      const allowed = fakeAdapter(DECIDER);
      const deps = decisionDeps([allowed, fakeAdapter(LEAD)], {
        kindLists: () => ({ routable: [], notRoutable: [], allowed: [DECIDER_ROW] }),
      });
      expect(resolveJudgementTarget({}, deps)).toEqual({ provider: DECIDER, model: "decider-lead" });
      await expect(judge({ state, questions }, deps)).resolves.toMatchObject({ provider: DECIDER });
      expect(keyUsed(allowed)).toBe("fixture-key-decider");
    });
  });
});

describe("the judge with an account switched off", () => {
  const questions: JudgementQuestions = { refund: { type: "noul", instructions: "Refund asked?" } };
  const state = { text: "I want my money back." };

  function adapter(provider: string): JudgementAdapter {
    return {
      provider,
      supports: ["choice", "score", "noul"],
      judge: vi.fn(async ({ model }) => ({ model, answers: { refund: { type: "noul" as const, noul: 0.9 } } })),
    };
  }

  function deps(
    accounts: Record<string, JudgementAccount>,
    overrides: Partial<JudgeServiceDeps> = {},
  ): JudgeServiceDeps {
    return {
      chain: () => [`${LEAD}/judge-a-lead`, `${OTHER}/judge-b-lead`],
      adapters: [adapter(LEAD), adapter(OTHER)],
      isConnected: () => true,
      isSwitchedOff: () => false,
      account: (provider) => accounts[provider] ?? { usable: true },
      resolveApiKey: async () => "k",
      resolveBaseUrl: () => undefined,
      sleep: async () => {},
      now: () => 0,
      ...overrides,
    };
  }
  const off: JudgementAccount = { usable: false, reason: "accounts-off" };
  const placed = { kindLists: () => ({ routable: [`${LEAD}/judge-a-lead`], notRoutable: [] }) };

  it("passes over a provider whose only account is off, and the chain moves on", () => {
    expect(resolveJudgementTarget({}, deps({ [LEAD]: off }))).toEqual({ provider: OTHER, model: "judge-b-lead" });
  });

  it("passes over the first placed row when its provider's accounts are off", () => {
    expect(resolveJudgementTarget({}, deps({ [LEAD]: off }, placed))).toEqual({
      provider: OTHER,
      model: "judge-b-lead",
    });
  });

  it("refuses a pin on a provider whose accounts are off", () => {
    expect(resolveJudgementTarget({ model: `${LEAD}/judge-a-pinned` }, deps({ [LEAD]: off }))).toBeNull();
  });

  it("refuses when nothing else can answer, saying why", async () => {
    const none = deps({ [LEAD]: off, [OTHER]: { usable: false, reason: "accounts-unavailable" } }, placed);
    const refusal = judge({ state, questions }, none);
    await expect(refusal).rejects.toBeInstanceOf(JudgementError);
    await expect(refusal).rejects.toMatchObject({
      kind: "not_connected",
      message:
        `no decision model provider can be used: ${LEAD} has every account switched off; ` +
        `${OTHER} has no account that can serve now`,
    });
  });

  // T-1207: an outsider's turn, with the lead's only account off for other people's use.
  const refusedForTurn: JudgementAccount = {
    usable: false,
    reason: "accounts-refused-for-turn",
    message: "Lead (Work key) is not used for other people's work. Turn it on in its account window.",
  };

  it("passes over a provider whose accounts are refused for this turn, and the chain moves on (T-1207)", async () => {
    const answer = await judge({ state, questions }, deps({ [LEAD]: refusedForTurn }));
    expect(answer.provider).toBe(OTHER);
  });

  it("refuses naming the account when no provider can serve this turn (T-1207)", async () => {
    const none = deps({ [LEAD]: refusedForTurn, [OTHER]: { usable: false, reason: "accounts-unavailable" } }, placed);
    await expect(judge({ state, questions }, none)).rejects.toMatchObject({
      message:
        `no decision model provider can be used: ${LEAD} is refused for this turn: ` +
        `Lead (Work key) is not used for other people's work. Turn it on in its account window; ` +
        `${OTHER} has no account that can serve now`,
    });
  });

  it("reads only the chosen account's key", async () => {
    const resolveApiKey = vi.fn(async (_provider: string, _profileId?: string, _use?: unknown) => "k");
    await judge(
      { state, questions },
      deps({ [LEAD]: { usable: true, profileId: `${LEAD}:second` } }, { resolveApiKey }),
    );
    expect(resolveApiKey).toHaveBeenCalledWith(
      LEAD,
      `${LEAD}:second`,
      expect.objectContaining({ kind: "judgement", automatic: true }),
    );
  });
});
