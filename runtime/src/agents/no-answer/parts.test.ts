import { describe, expect, it } from "vitest";
import type { AvailabilityReasonCode } from "../../canon/availability-verdict.js";
import type { AuthProfileStore, ProfileUsageStats } from "../auth-profiles/types.js";
import { accountLine, accountName } from "./accounts.js";
import { costsNoMore, modelName } from "./next-step.js";
import { forgetTurnActed, noteTurnRunStarts, noteTurnActed, turnMayHaveActed, watchTurnAttempt } from "./turn-acted.js";
import type { NoAnswerAccount, NoAnswerCard, NoAnswerWay } from "./types.js";
import { noAnswerMessage, noAnswerTitle } from "./words.js";

const NOW = Date.UTC(2026, 0, 5, 10, 0, 0);
const HOUR = 60 * 60 * 1000;

describe("one account's line", () => {
  const KEY = "openai:key";
  const line = (
    status: AvailabilityReasonCode,
    opts: { stats?: ProfileUsageStats; store?: Partial<AuthProfileStore>; retryAt?: number } = {},
  ): NoAnswerAccount =>
    accountLine({
      store: {
        version: 1,
        profiles: {
          [KEY]: {
            type: "api_key",
            provider: "openai",
            key: "sk-test", // secret-scan-ok: inert fixture
            metadata: { displayName: "Spare" },
          },
        },
        ...(opts.stats ? { usageStats: { [KEY]: opts.stats } } : {}),
        ...opts.store,
      },
      verdict: { profileId: KEY, status, canBill: true, ...(opts.retryAt ? { retryAt: opts.retryAt } : {}) },
      provider: "openai",
      model: "gpt-6.3-astra",
      now: NOW,
    });

  it("gives a time as a reset only where the provider gave it", () => {
    const until = NOW + HOUR;
    const limit = line("cooldown_account", { stats: { usageCooldownUntil: until, usageCooldownReason: "5h-limit" } });
    expect(limit).toMatchObject({ reason: "usage_limit", limit: "five_hour", resetAt: until });
    expect(limit).not.toHaveProperty("retryAt");

    const burst = line("cooldown_account", {
      stats: { usageCooldownUntil: until, usageCooldownReason: "rate-limit-burst" },
    });
    expect(burst).toMatchObject({ reason: "limited_no_time", retryAt: until });
    expect(burst).not.toHaveProperty("resetAt");

    const unknown = line("cooldown_account", { stats: { usageCooldownUntil: until, usageCooldownReason: "meter" } });
    expect(unknown).toMatchObject({ reason: "limited_no_time", retryAt: until });
  });

  it("tells a model's used-up limit from a rest its router gives it", () => {
    const rest = (reason: string, untilGiven = true) =>
      line("cooldown_account_model", {
        stats: {
          modelCooldowns: {
            "gpt-6.3-astra": { until: NOW + HOUR, reason, ...(untilGiven ? { untilGiven: true as const } : {}) },
          },
        },
      });
    expect(rest("usage_limit_reached")).toMatchObject({ reason: "usage_limit", scope: "model" });
    expect(rest("usage_limit_reached").resetAt).toBeDefined();
    // Arc's own pause after a refusal without a time is no reset.
    expect(rest("usage_limit_reached", false)).toMatchObject({ reason: "usage_limit", retryAt: NOW + HOUR });
    expect(rest("usage_limit_reached", false)).not.toHaveProperty("resetAt");
    expect(rest("model_cooldown")).toMatchObject({ reason: "limited_no_time", scope: "model" });
    expect(rest("model_cooldown")).not.toHaveProperty("resetAt");
  });

  it("says what the person can do, and whose setting it is only where the record says so", () => {
    expect(line("auth_expired")).toMatchObject({ reason: "key_refused", fix: "replace_key" });
    expect(line("cooldown_account", { stats: { disabledUntil: NOW + HOUR, disabledReason: "billing" } })).toMatchObject(
      { reason: "no_credit", fix: "add_credit" },
    );
    expect(line("billing_hold")).toMatchObject({ reason: "waits_for_billing_answer", fix: "answer_billing" });
    const waits = { accountKindPlaces: { [KEY]: { stepOpenAt: NOW, everyUseWaits: true as const } } };
    expect(line("only_when_picked_account", { store: waits }).reason).toBe("waits_for_answer");
    expect(line("only_when_picked_account").reason).toBe("only_when_picked");
    const arcUse = (by: string) => ({ arcUse: { [KEY]: { allowed: false, by, at: "2026-01-01T00:00:00.000Z" } } });
    expect(line("not_used_in_arc", { store: arcUse("operator") }).setByOwner).toBe(true);
    expect(line("not_used_in_arc", { store: arcUse("upgrade") })).not.toHaveProperty("setByOwner");
  });
});

describe("accounts that would read the same", () => {
  const UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const signIn = (provider = "openai-codex", metadata?: Record<string, string>) => ({
    type: "oauth" as const,
    provider,
    access: "a",
    refresh: "r",
    expires: NOW + HOUR,
    ...(metadata ? { metadata } : {}),
  });
  const names = (profiles: AuthProfileStore["profiles"]) => {
    const store: AuthProfileStore = { version: 1, profiles };
    return Object.keys(profiles).map((id) => accountName(store, id));
  };

  it("numbers those without a name, and shows no id, UUID or email", () => {
    const read = names({
      "openai-codex:default": signIn(),
      [`openai-codex:${UUID}`]: signIn(),
      "openai-codex:robin@example.com": signIn(),
      "openai-codex:studio": signIn(),
    });
    expect(new Set(read.slice(0, 3))).toEqual(
      new Set(["ChatGPT account (1)", "ChatGPT account (2)", "ChatGPT account (3)"]),
    );
    expect(read[3]).toBe("ChatGPT (studio) account");
    expect(read.join()).not.toMatch(/default|7c9e6679|@/);
  });

  it("numbers those of one name the same way", () => {
    const work = () => signIn("openai-codex", { displayName: "Work" });
    const read = names({ "openai-codex:default": work(), [`openai-codex:${UUID}`]: work() });
    expect(new Set(read)).toEqual(new Set(["Work (1)", "Work (2)"]));
  });

  it("says which one is the key where a sign-in at the same company has its name", () => {
    const key = (provider: string) => ({
      type: "api_key" as const,
      provider,
      key: "sk-test", // secret-scan-ok: inert fixture
      metadata: { displayName: "Work" },
    });
    const work = { displayName: "Work" };
    expect(names({ "openai-codex:default": signIn("openai-codex", work), "openai:default": key("openai") })).toEqual([
      "Work",
      "Work (API key)",
    ]);
    expect(names({ "anthropic:1": signIn("anthropic", work), "anthropic:2": key("anthropic") })).toEqual([
      "Work",
      "Work (API key)",
    ]);
    expect(names({ "anthropic:default": signIn("anthropic", work), "openai:default": key("openai") })).toEqual([
      "Work",
      "Work",
    ]);
  });

  it("leaves a lone account as it is", () => {
    expect(names({ "openai-codex:default": signIn(), "anthropic:default": signIn("anthropic") })).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe("the card in plain text", () => {
  const account = (over: Partial<NoAnswerAccount>): NoAnswerAccount => ({
    name: "Work",
    provider: "OpenAI",
    product: "ChatGPT",
    reason: "usage_limit",
    ...over,
  });
  const card = (over: Partial<NoAnswerCard>): NoAnswerCard => ({
    model: { ref: "openai-codex/gpt-6.3-astra", name: "GPT-6.3 Astra" },
    accounts: [],
    mayHaveActed: false,
    ownMessage: true,
    ...over,
  });

  it("says one limit once, and who is back first only when every time is known", () => {
    const three = (last?: number) => [
      account({ name: "Studio", resetAt: NOW + HOUR }),
      account({ name: "Work", resetAt: NOW + 3 * HOUR }),
      account({ name: "Family", ...(last ? { resetAt: last } : {}) }),
    ];
    const once = "The 3 ChatGPT accounts Arc may use for this chat are at their limit.";
    expect(noAnswerMessage(card({ accounts: three(NOW + 5 * HOUR) }), NOW)).toContain(
      `${once} Studio is back first, at 11:00 UTC.`,
    );
    const untimed = noAnswerMessage(card({ accounts: three() }), NOW);
    expect(untimed).toContain(once);
    expect(untimed).not.toContain("back first");
  });

  const way = (over: Partial<NoAnswerWay>): NoAnswerWay => ({
    ref: "openai/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    account: "Work",
    profileId: "openai:key",
    provider: "OpenAI",
    bill: "bills",
    billing: "pay_per_use",
    ...over,
  });

  it("says what a way costs, and at which provider an account of the same name is", () => {
    const other = account({ provider: "Anthropic", product: "Claude", reason: "sign_in_expired" });
    expect(noAnswerMessage(card({ accounts: [other], paid: way({}) }), NOW)).toContain(
      "Work at OpenAI can answer with GPT-6.3 Astra, but it bills per use.",
    );
    const plan = way({ account: "Studio", billing: "plan_can_cost_extra" });
    expect(noAnswerMessage(card({ accounts: [other], paid: plan }), NOW)).toContain(
      "Studio can answer with GPT-6.3 Astra, but it can cost extra.",
    );
    const credits = way({ provider: "MiniMax", bill: "plan_credits", billing: "in_your_plan" });
    expect(noAnswerMessage(card({ accounts: [other], use: credits }), NOW)).toContain(
      "Past its limit, the MiniMax plan can use credits you bought.",
    );
  });

  it("says where to appeal, and that an account kept for when it is picked can answer", () => {
    const accounts = [
      account({ reason: "suspended", appealUrl: "https://example.com/appeal" }),
      account({ name: "Spare", reason: "only_when_picked", profileId: "openai-codex:spare" }),
    ];
    const notKnownToBill = new Set(["openai-codex:spare"]);
    const said = noAnswerMessage(card({ accounts }), NOW, { notKnownToBill });
    expect(said).toContain("Its owner can appeal at https://example.com/appeal.");
    expect(said).toContain("Spare can answer, but is used for chat only when you pick it.");
    // One that is known to bill isn't offered in passing, without its price.
    expect(noAnswerMessage(card({ accounts }), NOW)).not.toContain("Spare");
  });

  it("lets a router that refused the model answer for itself", () => {
    const behind = account({ reason: "model_not_offered", router: "CLIProxyAPI" });
    expect(noAnswerMessage(card({ accounts: [behind] }), NOW)).toContain(
      "Work: CLIProxyAPI doesn't offer this model on this account.",
    );
  });

  it("names three accounts and counts the rest", () => {
    const accounts = ["One", "Two", "Three", "Four", "Five"].map((name) =>
      account({ name, reason: "model_not_offered" }),
    );
    const said = noAnswerMessage(card({ accounts }), NOW);
    expect(said).toContain("Three: OpenAI doesn't offer this model on this account.");
    expect(said).toContain("2 more accounts can't answer either.");
    expect(said).not.toContain("Four");
  });

  it("leaves the owner's own settings out beside a real fault, and says them when they are the reason", () => {
    const off = account({ name: "Old laptop", reason: "turned_off", setByOwner: true });
    expect(noAnswerMessage(card({ accounts: [account({}), off] }), NOW)).not.toContain("Old laptop");
    expect(noAnswerMessage(card({ accounts: [off] }), NOW)).toContain("Old laptop: you turned this account off.");
  });

  it.each([
    ["sign_in_expired", "Sign in again"],
    ["key_refused", "Replace it"],
    ["router_key_refused", "Replace that key"],
    ["turned_off", "Turn it on again"],
    ["not_used_in_arc", "Change that"],
    ["paused_in_router", "Open the account"],
    ["not_for_unattended", "Change that"],
    ["not_for_others", "Change that"],
    ["waits_for_billing_answer", "Answer"],
    ["waits_for_answer", "Answer"],
  ] as const)("names the step the owner has to take, and where: %s", (reason, step) => {
    const said = noAnswerMessage(card({ accounts: [account({ reason })] }), NOW);
    expect(said).toContain(`. ${step} under Admin → Accounts & Pools.`);
  });

  it("asks nobody to send a message that wasn't theirs", () => {
    const said = noAnswerMessage(card({ accounts: [account({ resetAt: NOW + HOUR })], ownMessage: false }), NOW);
    expect(said).not.toMatch(/send your message/i);
  });

  it("titles a turn that had begun as one that stopped", () => {
    expect(noAnswerTitle(card({ mayHaveActed: true }))).toBe("GPT-6.3 Astra stopped before it finished");
    expect(noAnswerTitle(card({}))).toBe("GPT-6.3 Astra can't answer right now");
  });

  it("names router models from the maker entry and never from a plan provider", () => {
    expect(modelName({ provider: "cliproxy", model: "claude-haiku-5-5" })).toBe("Claude Haiku 5.5");
    expect(modelName({ provider: "cliproxy", model: "anthropic/claude-haiku-5-5" })).toBe("Claude Haiku 5.5");
    expect(modelName({ provider: "cliproxy", model: "qwen3.7-plus" })).toBe("Qwen3.7 Plus");
    expect(modelName({ provider: "cliproxy", model: "kimi-k2.5" })).toBe("kimi-k2.5");
    expect(modelName({ provider: "cliproxy", model: "doubao-seed-2.1-pro" })).toBe("doubao-seed-2.1-pro");
    expect(modelName({ provider: "modelstudio", model: "qwen3.7-plus" })).toBe("Qwen3.7 Plus (Coding Plan)");
    expect(modelName({ provider: "cliproxy", model: "custom-unknown-model" })).toBe("custom-unknown-model");
  });
});

describe("a way that bills in place of the asked model", () => {
  const openai = (model: string) => ({ provider: "openai", model });

  it("is the same model or one that lists no higher, and never one without a known price", () => {
    expect(costsNoMore(openai("gpt-6.2-astra"), openai("gpt-6.2-sol"))).toBe(true);
    expect(costsNoMore(openai("gpt-6.2-sol"), openai("gpt-6.2-astra"))).toBe(false);
    // A plan's row says 0: the model goes by its price per use.
    const onPlan = { provider: "openai-codex", model: "gpt-6.2-sol" };
    expect(costsNoMore(onPlan, openai("gpt-6.2-sol"))).toBe(true);
    expect(costsNoMore(onPlan, openai("gpt-6.2-astra"))).toBe(false);
    expect(costsNoMore(openai("gpt-6.2-astra"), openai("no-such-model"))).toBe(false);
  });
});

describe("whether a turn may have done something", () => {
  const RUN = "run-turn-acted";

  it("is no until an attempt writes or calls a tool, and stays yes from then on", () => {
    forgetTurnActed(RUN);
    noteTurnRunStarts(RUN, false);
    expect(turnMayHaveActed(RUN, true)).toBe(false);
    watchTurnAttempt(RUN).ended(false);
    expect(turnMayHaveActed(RUN, true)).toBe(false);
    watchTurnAttempt(RUN).ended(true);
    noteTurnRunStarts(RUN, true);
    watchTurnAttempt(RUN).ended(false);
    expect(turnMayHaveActed(RUN, true)).toBe(true);
  });

  it("is yes where nobody can tell", () => {
    forgetTurnActed(RUN);
    expect(turnMayHaveActed(RUN, true)).toBe(true);
    expect(turnMayHaveActed(RUN, false)).toBe(false);
    noteTurnRunStarts(RUN, true);
    expect(turnMayHaveActed(RUN, true)).toBe(true);
    forgetTurnActed(RUN);
    noteTurnRunStarts(RUN, false);
    // An attempt that throws never says how it ended.
    watchTurnAttempt(RUN);
    expect(turnMayHaveActed(RUN, false)).toBe(true);
    forgetTurnActed(RUN);
    noteTurnActed(RUN);
    expect(turnMayHaveActed(RUN, false)).toBe(true);
    forgetTurnActed(RUN);
  });
});
