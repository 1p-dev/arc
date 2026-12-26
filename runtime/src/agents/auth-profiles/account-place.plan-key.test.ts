/**
 * One key, two bills: Volcengine's Coding Plan runs on the vendor's ordinary key, stored as `volcengine`. Allowing a
 * plan model switches the key on for the plan's models only; an ordinary model on the same key bills per use, so it
 * waits for the operator's own yes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountConsentedForHarnessPool, listedAccountsFromPool } from "../../gateway/harness-pool/effective-pool.js";
import { usableListedAccounts } from "../../gateway/harness-pool/list.js";
import { automaticKindsOf } from "../../gateway/new-models-notice.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { collectNotRoutableAnnotations } from "../not-routable-annotation.js";
import { chatAccountFactsFromStore } from "../routing/chat-row-routability.js";
import { closeRoutingStore, readAllowedModelKeys, setModelSwitch, setRoutingDbPathForTests } from "../routing/store.js";
import { placeAccountForAllowedModel, placeAccountForKind, setAccountPlace } from "./account-place.js";
import {
  accountUsedFor,
  billingPhraseOfStoredProfile,
  partitionRoutableProfiles,
  providerRoutability,
  readAccountPlace,
  readAccountYes,
} from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const KEY = "volcengine:default";
const PLAN = { provider: "volcengine-plan", modelId: "doubao-seed-2.1-pro" };
const PER_USE = { provider: "volcengine", modelId: "doubao-per-use" };
type Row = typeof PLAN;

/** The accounts of `order` an automatic use of the row may take. */
const automaticOf = (store: AuthProfileStore, row: Row, id: string) =>
  partitionRoutableProfiles({ store, ...row, kind: "chat", order: [id], use: "automatic" }).routable;

/** Whether a harness turn on the row's provider may use the account, asked of the pool walk and of the pool's list. */
function harnessMayUse(store: AuthProfileStore, row: Row, id: string): { walk: boolean; list: boolean } {
  const pool = {
    id: "p1",
    name: "P1",
    isDefault: false,
    accountOrder: [id],
    strategy: { kind: "inherit" },
  } as Parameters<typeof listedAccountsFromPool>[0]["pool"];
  const list = listedAccountsFromPool({ pool, harness: "opencode", store });
  return {
    walk: accountConsentedForHarnessPool({ store, profileId: id, record: undefined, provider: row.provider }),
    list: usableListedAccounts(list, row.provider, store, [id]).includes(id),
  };
}

describe("a coding plan's model on the vendor's ordinary key", () => {
  let dir: string;
  let savedSingleStore: string | undefined;

  const read = (): AuthProfileStore => ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
  const allow = (row: { provider: string; modelId: string }, rowPhrase: "in_your_plan" | "pay_per_use") =>
    placeAccountForAllowedModel({ ...row, kind: "chat", rowPhrase, via: "page", agentDir: dir });
  const automatic = (store: AuthProfileStore, row: { provider: string; modelId: string }) =>
    partitionRoutableProfiles({ store, ...row, kind: "chat", order: [KEY], use: "automatic" }).routable;

  beforeEach(() => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    setRoutingDbPathForTests(":memory:");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-key-"));
    fs.writeFileSync(
      path.join(dir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        accountYesSince: Date.now() - 60_000,
        profiles: { [KEY]: { type: "api_key", provider: "volcengine", key: "fixture-key" } }, // secret-scan-ok
        accountPlace: { [KEY]: "not_routable" },
      }),
    );
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("allowing a plan model leaves an ordinary model on the same key waiting for a yes", async () => {
    expect(await allow(PLAN, "in_your_plan")).toBe(KEY);
    const store = read();
    expect(readAccountYes(store, KEY, "chat")?.phrase).toBe("in_your_plan");
    expect(automatic(store, PLAN)).toEqual([KEY]);
    expect(automatic(store, PER_USE)).toEqual([]);
    expect(providerRoutability({ store, ...PLAN, kind: "chat" })).toEqual({ routable: true });
    expect(providerRoutability({ store, ...PER_USE, kind: "chat" })).toMatchObject({ routable: false, canBill: true });
    expect(accountUsedFor({ store, profileId: KEY })?.find((row) => row.kind === "chat")).toMatchObject({
      routable: false,
      phrase: "pay_per_use",
      why: "needs_ok",
    });
  });

  it("the model list marks the ordinary model as waiting and not the plan's, in either order", async () => {
    await allow(PLAN, "in_your_plan");
    for (const rows of [
      [PLAN, PER_USE],
      [PER_USE, PLAN],
    ]) {
      const lookup = collectNotRoutableAnnotations({ agentDir: dir });
      const answers = new Map(rows.map((row) => [row.provider, lookup(row.provider, row.modelId)]));
      expect(answers.get(PLAN.provider)).toBeUndefined();
      expect(answers.get(PER_USE.provider)).toMatchObject({ level: "account" });
    }
  });

  it("the account's row names the plan in use, and keeps the key's own billing for every check of a yes", async () => {
    const chatRow = () => accountUsedFor({ store: read(), profileId: KEY })?.find((row) => row.kind === "chat");
    expect(chatRow()).not.toHaveProperty("planInUse");

    await allow(PLAN, "in_your_plan");
    expect(chatRow()).toMatchObject({
      planInUse: { provider: "volcengine-plan", label: "Volcengine Coding Plan" },
      routable: false,
      phrase: "pay_per_use",
      canBill: true,
    });
    expect(automaticKindsOf(read(), "volcengine-plan", Date.now()).get("chat")).toBe("in_your_plan");
    expect(automaticKindsOf(read(), "volcengine", Date.now()).has("chat")).toBe(false);

    // Off in Arc it is used for nothing, the plan's models included.
    const offInArc: AuthProfileStore = {
      ...read(),
      arcUse: { [KEY]: { allowed: false, by: "operator", at: "2026-12-23T00:00:00.000Z" } },
    };
    const offRow = accountUsedFor({ store: offInArc, profileId: KEY })?.find((row) => row.kind === "chat");
    expect(offRow).toMatchObject({ why: "not_used_in_arc" });
    expect(offRow).not.toHaveProperty("planInUse");

    // Switched off for chat, the plan's models stop too.
    await setAccountPlace({ profileId: KEY, kind: "chat", place: "not_routable", agentDir: dir });
    expect(chatRow()).not.toHaveProperty("planInUse");
    expect(automatic(read(), PLAN)).toEqual([]);
  });

  it("allowing the ordinary model afterwards is a yes of its own, and covers both", async () => {
    await allow(PLAN, "in_your_plan");
    expect(await allow(PER_USE, "pay_per_use")).toBe(KEY);
    const store = read();
    expect(readAccountYes(store, KEY, "chat")?.phrase).toBe("pay_per_use");
    expect(automatic(store, PER_USE)).toEqual([KEY]);
    expect(automatic(store, PLAN)).toEqual([KEY]);
    const chat = accountUsedFor({ store, profileId: KEY })?.find((row) => row.kind === "chat");
    expect(chat).toMatchObject({ routable: true, phrase: "pay_per_use" });
    expect(chat).not.toHaveProperty("planInUse");
  });

  it("a second plan model writes nothing: the key is on for the plan", async () => {
    await allow(PLAN, "in_your_plan");
    expect(await allow({ ...PLAN, modelId: "minimax-m3" }, "in_your_plan")).toBeUndefined();
  });

  it("switching the key on for chat in its own window covers both", async () => {
    await setAccountPlace({ profileId: KEY, kind: "chat", place: "routable", yes: { via: "page" }, agentDir: dir });
    const store = read();
    expect(automatic(store, PER_USE)).toEqual([KEY]);
    expect(automatic(store, PLAN)).toEqual([KEY]);
  });

  it("Chat switched off stops a plan model that is still allowed, whoever asks", async () => {
    await allow(PLAN, "in_your_plan");
    await setAccountPlace({ profileId: KEY, kind: "chat", place: "not_routable", agentDir: dir });
    const store = read();
    expect(automatic(store, PLAN)).toEqual([]);
    // `canBill` is what keeps an allowed row from lifting a key that is kept out.
    expect(providerRoutability({ store, ...PLAN, kind: "chat" })).toMatchObject({ routable: false, canBill: true });
    const facts = chatAccountFactsFromStore(store);
    for (const profileId of [undefined, KEY]) {
      const row = { provider: PLAN.provider, model: PLAN.modelId, ...(profileId ? { profileId } : {}) };
      expect(facts.accountReason(row)).toBe("placed_not_routable");
      expect(facts.accountCanBill(row)).toBe(true);
    }
    expect(partitionRoutableProfiles({ store, ...PLAN, kind: "chat", order: [KEY], use: "allowed" }).routable).toEqual(
      [],
    );
  });

  it("a harness uses the key on the plan's models, and not on an ordinary one", async () => {
    await allow(PLAN, "in_your_plan");
    expect(harnessMayUse(read(), PLAN, KEY)).toEqual({ walk: true, list: true });
    expect(harnessMayUse(read(), PER_USE, KEY)).toEqual({ walk: false, list: false });
  });

  it("with no yes at all a plan model still waits, and a reader that names no provider is not let through", async () => {
    const placedWithoutYes: AuthProfileStore = { ...read(), accountPlace: { [KEY]: "routable" } };
    expect(automatic(placedWithoutYes, PLAN)).toEqual([]);
    await allow(PLAN, "in_your_plan");
    expect(readAccountPlace(read(), KEY, "chat", PLAN.modelId)).toBe("not_routable");
  });

  it("a plan model on the key says it is in the plan; an ordinary one bills per use", () => {
    const store = read();
    expect(billingPhraseOfStoredProfile(store, KEY, PLAN.modelId, PLAN.provider)).toBe("in_your_plan");
    expect(billingPhraseOfStoredProfile(store, KEY, PER_USE.modelId, PER_USE.provider)).toBe("pay_per_use");
    // Another provider's model says nothing about this key.
    expect(billingPhraseOfStoredProfile(store, KEY, "gpt-6.2-sol", "openai-codex")).toBe("pay_per_use");
  });
});

describe("a key stored under the plan's own name", () => {
  const PLAN_KEY = "volcengine-plan:default";
  let dir: string;
  let savedSingleStore: string | undefined;

  const read = (): AuthProfileStore => ensureAuthProfileStore(dir, { allowKeychainPrompt: false });

  /** As the plan's connect card leaves it: chat on, with the yes given to the plan, or with none. */
  function seed(yes: boolean): void {
    const at = Date.now() - 30_000;
    fs.writeFileSync(
      path.join(dir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        accountYesSince: at - 30_000,
        profiles: { [PLAN_KEY]: { type: "api_key", provider: "volcengine-plan", key: "fixture-key" } }, // secret-scan-ok
        accountPlace: { [PLAN_KEY]: "routable" },
        ...(yes
          ? { accountYes: { [PLAN_KEY]: { chat: { by: "operator", at, via: "add", phrase: "in_your_plan" } } } }
          : {}),
      }),
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    setRoutingDbPathForTests(":memory:");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-card-key-"));
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    { name: "no yes", yes: false },
    { name: "a yes given to the plan", yes: true },
  ])("with $name, the plan's models are used and an ordinary one waits", ({ yes }) => {
    seed(yes);
    const store = read();
    expect(automaticOf(store, PLAN, PLAN_KEY)).toEqual([PLAN_KEY]);
    expect(automaticOf(store, PER_USE, PLAN_KEY)).toEqual([]);
    expect(
      partitionRoutableProfiles({ store, ...PER_USE, kind: "chat", order: [PLAN_KEY], use: "allowed" }).routable,
    ).toEqual([]);
    expect(providerRoutability({ store, ...PLAN, kind: "chat" })).toEqual({ routable: true });
    expect(providerRoutability({ store, ...PER_USE, kind: "chat" })).toMatchObject({ routable: false, canBill: true });
    const named = { provider: PER_USE.provider, model: PER_USE.modelId, profileId: PLAN_KEY };
    expect(chatAccountFactsFromStore(store).accountReason(named)).toBe("placed_not_routable");
    expect(chatAccountFactsFromStore(store).accountCanBill(named)).toBe(true);
    expect(harnessMayUse(store, PLAN, PLAN_KEY)).toEqual({ walk: true, list: true });
    expect(harnessMayUse(store, PER_USE, PLAN_KEY)).toEqual({ walk: false, list: false });
    const verdict = evaluateAvailability(
      { kind: "chat", modelRef: { provider: PER_USE.provider, model: PER_USE.modelId }, caller: "automatic" },
      {
        store,
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
        providers: [],
        readPool: () => ({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [PLAN_KEY],
          strategy: { kind: "inherit" },
        }),
        isModelRefused: () => false,
      },
    );
    expect(verdict.automatic).toBe(false);
    expect(verdict.accounts).toMatchObject([{ profileId: PLAN_KEY, status: "billing_hold", canBill: true }]);
  });

  it("switching the last key off for chat switches off the allowed models of the plan and of the vendor", async () => {
    seed(true);
    setModelSwitch("chat", "volcengine-plan/doubao-seed-2.1-pro", "always");
    setModelSwitch("chat", "volcengine/doubao-per-use", "always");
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    const off = await placeAccountForKind({
      profileId: PLAN_KEY,
      kind: "chat",
      place: "not_routable",
      agentDir: dir,
    });
    expect(off.clearedAllowed.toSorted()).toEqual(["volcengine-plan/doubao-seed-2.1-pro", "volcengine/doubao-per-use"]);
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
  });

  it("keeps the plan's allowed models while another key is on for the plan", async () => {
    seed(true);
    const file = path.join(dir, "auth-profiles.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    const other = "volcengine:default";
    stored.profiles[other] = { type: "api_key", provider: "volcengine", key: "fixture-key-2" }; // secret-scan-ok
    stored.accountPlace[other] = "routable";
    stored.accountYes[other] = stored.accountYes[PLAN_KEY];
    fs.writeFileSync(file, JSON.stringify(stored));
    clearRuntimeAuthProfileStoreSnapshots();
    setModelSwitch("chat", "volcengine-plan/doubao-seed-2.1-pro", "always");
    setModelSwitch("chat", "volcengine/doubao-per-use", "always");

    // The other key's yes was given to the plan, so nothing is left on for the vendor's ordinary models.
    expect(
      await placeAccountForKind({ profileId: PLAN_KEY, kind: "chat", place: "not_routable", agentDir: dir }),
    ).toEqual({ found: true, clearedAllowed: ["volcengine/doubao-per-use"] });
    expect([...readAllowedModelKeys("chat")]).toEqual(["volcengine-plan/doubao-seed-2.1-pro"]);
  });

  it("allowing the ordinary model records a yes to per-use billing and switches it on; the plan stays on", async () => {
    seed(true);
    expect(
      await placeAccountForAllowedModel({
        ...PER_USE,
        kind: "chat",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBe(PLAN_KEY);
    const store = read();
    expect(readAccountYes(store, PLAN_KEY, "chat")?.phrase).toBe("pay_per_use");
    expect(automaticOf(store, PER_USE, PLAN_KEY)).toEqual([PLAN_KEY]);
    expect(automaticOf(store, PLAN, PLAN_KEY)).toEqual([PLAN_KEY]);
    expect(harnessMayUse(store, PER_USE, PLAN_KEY)).toEqual({ walk: true, list: true });
  });

  it("a yes to per-use billing given in the key's window covers the ordinary models, and the row says it bills", async () => {
    seed(true);
    const chatRow = () => accountUsedFor({ store: read(), profileId: PLAN_KEY })?.find((row) => row.kind === "chat");
    const switchOn = (confirmedPerUse?: true) =>
      placeAccountForKind({
        profileId: PLAN_KEY,
        kind: "chat",
        place: "routable",
        yes: { via: "page" },
        ...(confirmedPerUse ? { confirmedPerUse } : {}),
        agentDir: dir,
      });

    await switchOn();
    expect(automaticOf(read(), PER_USE, PLAN_KEY)).toEqual([]);
    const plan = { provider: "volcengine-plan", label: "Volcengine Coding Plan" };
    expect(chatRow()).toMatchObject({
      routable: true,
      phrase: "in_your_plan",
      canBill: false,
      planInUse: plan,
      perUseAsk: { plan: plan.label },
    });
    expect(automaticKindsOf(read(), "volcengine-plan", Date.now()).get("chat")).toBe("in_your_plan");
    expect(automaticKindsOf(read(), "volcengine", Date.now()).has("chat")).toBe(false);

    await switchOn(true);
    expect(automaticOf(read(), PER_USE, PLAN_KEY)).toEqual([PLAN_KEY]);
    expect(chatRow()).toMatchObject({ routable: true, phrase: "pay_per_use", canBill: true });
    expect(chatRow()).not.toHaveProperty("planInUse");
    expect(chatRow()).not.toHaveProperty("perUseAsk");

    await setAccountPlace({ profileId: PLAN_KEY, kind: "chat", place: "not_routable", agentDir: dir });
    expect(automaticOf(read(), PLAN, PLAN_KEY)).toEqual([]);
    expect(chatRow()).toMatchObject({
      routable: false,
      phrase: "in_your_plan",
      canBill: false,
      perUseAsk: { plan: plan.label },
    });
    expect(chatRow()).not.toHaveProperty("planInUse");
  });
});
