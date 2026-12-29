/** Each refusal for want of an account names what was read, and the change it asks for lets the same start through. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEPT_FOR_PICK_START } from "../../gateway/harness-pool/only-when-picked-text.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { confirmAccountPlaces, placeAccountForKind } from "../auth-profiles/account-place.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { upsertAuthProfileWithLock } from "../auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { type AccountPool, writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeHarnessPoolValue } from "../routing/store.js";
import {
  eligibleHarnessesForEntry,
  type EligibleHarnessesParams,
  resolveSessionStartTarget,
} from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const GPT = "openai-codex/gpt-6.2-sol";
const BILLED_GPT = "openai/gpt-6.2";
const PLAN = "openai-codex:plan";
const KEY = "openai:key";
const PLAN_KEY = "volcengine-plan:key";
const AT = "2026-12-01T00:00:00.000Z";
const signIn = {
  type: "oauth" as const,
  provider: "openai-codex",
  access: "a",
  refresh: "r",
  expires: Date.now() + 3_600_000,
};
const PROFILES: AuthProfileStore["profiles"] = {
  [PLAN]: signIn,
  "openai-codex:other": { ...signIn, access: "b" },
  [KEY]: { type: "api_key", provider: "openai", key: "fixture" }, // secret-scan-ok: test fixture
  "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture" }, // secret-scan-ok: test fixture
  [PLAN_KEY]: { type: "api_key", provider: "volcengine-plan", key: "fixture" }, // secret-scan-ok: test fixture
};
const ALL_ON: AuthProfileStore["accountPlace"] = Object.fromEntries(
  Object.keys(PROFILES).map((id) => [id, "routable" as const]),
);
const storeWith = (extras: Partial<AuthProfileStore> = {}): AuthProfileStore => ({
  version: 1,
  profiles: { ...PROFILES },
  accountPlace: ALL_ON,
  ...extras,
});

let scratch = "";
let savedStateDir: string | undefined;

function writeTeam(accountOrder: string[], extras: Partial<AccountPool> = {}): void {
  writeAccountPool({
    id: "team",
    name: "Team",
    isDefault: false,
    strategy: { kind: "inherit" },
    accountOrder,
    ...extras,
  });
}

/** The Run on menu's row for `harness`, which is judged as a start is. */
function rowOf(harness: string, entry: string, store: AuthProfileStore, asked: Partial<EligibleHarnessesParams> = {}) {
  const answer = eligibleHarnessesForEntry(
    { cfg: {}, agentId: "coder", poolId: "team", entry, store, ...asked },
    {
      familyHarnessesOf: (provider) =>
        provider === "anthropic" ? ["claude"] : provider === "openai-codex" ? ["codex"] : [],
      lookupModelMeta: () => undefined,
    },
  );
  return answer.harnesses.find((row) => row.harness === harness);
}

const claudeRow = (entry: string, store: AuthProfileStore, asked: Partial<EligibleHarnessesParams> = {}) =>
  rowOf("claude", entry, store, asked);

/** An Antigravity agent on a paired computer, with no account pool set and its sign-ins in Default Pool. */
async function antigravityAgent(): Promise<void> {
  await changeMachine("dev-box", () => ({
    write: {
      kind: "sidekick",
      name: "dev-box",
      nodeId: "node-dev-box-0001",
      setup: [],
      notes: "",
      provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
    },
    result: undefined,
  }));
  await setAgentHarness({ ...defaultAgentHarnessRow("agy", "antigravity"), machine: "dev-box", reach: "computer" });
  writeHarnessPoolValue("antigravity", { accounts: [] });
  writeTeam([PLAN], { id: "default", name: "Default Pool", isDefault: true });
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "no-usable-account-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  flushRouterCaches();
  await setAgentHarness(defaultAgentHarnessRow("coder", "codex"));
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("an account in the pool that one change lets serve", () => {
  const off = { allowed: false, by: "operator", at: AT };
  const on = { ...off, allowed: true };
  it.each<{
    name: string;
    entry?: string;
    account?: string;
    forAgent?: true;
    broken: Partial<AuthProfileStore>;
    says: string;
    fixed?: Partial<AuthProfileStore>;
  }>([
    {
      name: "is off in Arc",
      broken: { arcUse: { [PLAN]: off } },
      says: "One that could is not used in Arc. To use it, turn on Use in Arc for it (Admin, Accounts & Pools).",
      fixed: { arcUse: { [PLAN]: on } },
    },
    {
      name: "is turned off",
      broken: { operatorDisabled: { [PLAN]: { setAt: 1 } } },
      says: "One that could is turned off. To use it, turn it back on (Admin, Accounts & Pools).",
    },
    {
      name: "is signed out",
      broken: { profiles: { ...PROFILES, [PLAN]: { ...signIn, access: "", refresh: "" } } },
      says: "One that could is signed out. To use it, connect it again (Admin, Accounts & Pools).",
    },
    {
      name: "is used only when picked",
      broken: { accountPlace: { ...ALL_ON, [PLAN]: "not_routable" } },
      says: "One that could is used only when picked, because Chat is off for it. Switch Chat on for that account in its Used for panel (Admin, Accounts & Pools). Arc's own chats can then use it by themselves too.",
    },
    {
      name: "is not for agents",
      forAgent: true,
      broken: { agentUse: { [PLAN]: off } },
      says: 'One that could is not for agents. To use it, switch on "Let my agents use it" for it (Admin, Accounts & Pools).',
      fixed: { agentUse: { [PLAN]: on } },
    },
    {
      name: "can bill and is not on for chat",
      entry: BILLED_GPT,
      account: KEY,
      broken: { accountPlace: { ...ALL_ON, [KEY]: "not_routable" } },
      says: "One that could can bill and is not on for chat. To use it, switch Chat on for it in its Used for panel (Admin, Accounts & Pools).",
    },
    {
      name: "can't bill, and waits for Chat since it was corrected to be on a plan",
      broken: {
        accountPlace: { ...ALL_ON, [PLAN]: "not_routable" },
        accountKindPlaces: { [PLAN]: { places: {}, harnessesWaitForChat: true } },
      },
      says: "An account that could serve it is off for Chat. To use it, switch Chat on in its Used for panel (Admin → Accounts & Pools). Arc's own chats can then use it by themselves too.",
    },
    {
      name: "is turned off and, corrected to be on a plan, off for Chat",
      broken: {
        operatorDisabled: { [PLAN]: { setAt: 1 } },
        accountPlace: { ...ALL_ON, [PLAN]: "not_routable" },
        accountKindPlaces: { [PLAN]: { places: {}, harnessesWaitForChat: true } },
      },
      says: "One that could is turned off and is off for Chat. To use it, turn it back on and switch Chat on for it in its Used for panel (Admin, Accounts & Pools).",
    },
    {
      name: "is a plan's key that is off for Chat, for its vendor's model that bills",
      entry: "volcengine/doubao-seed-2.1-pro",
      account: PLAN_KEY,
      broken: { accountPlace: { ...ALL_ON, [PLAN_KEY]: "not_routable" } },
      says: "One that could can bill and is not on for chat. To use it, switch Chat on for it in its Used for panel (Admin, Accounts & Pools).",
    },
    {
      name: "needs two changes",
      broken: { arcUse: { [PLAN]: off }, operatorDisabled: { [PLAN]: { setAt: 1 } } },
      says: "One that could is not used in Arc and is turned off. To use it, turn on Use in Arc for it and turn it back on (Admin, Accounts & Pools).",
    },
  ])("$name", ({ entry = GPT, account = PLAN, forAgent, broken, says, fixed }) => {
    writeTeam([account]);
    const asked = forAgent ? { forAgent } : {};
    expect(claudeRow(entry, storeWith(broken), asked)).toMatchObject({
      eligible: false,
      code: "pool_no_usable_account",
      reason: `No usable account in account pool "Team" can serve ${entry} on Claude Code. ${says}`,
    });
    expect(claudeRow(entry, storeWith(fixed), asked)?.eligible).toBe(true);
  });
});

describe("how a refusal names the model and picks the account it describes", () => {
  it.each([
    [PLAN, GPT, "GPT-6.2 Sol"],
    ["anthropic:key", "anthropic/claude-opus-5-6", "Claude Opus 5.6"],
  ])("calls the model by its name for a person, and by its ref for an agent (%s)", (account, entry, name) => {
    writeTeam([account]);
    const store = storeWith({ operatorDisabled: { [PLAN]: { setAt: 1 } } });
    const start = (model: string) => `No usable account in account pool "Team" can serve ${model} on Claude Code. `;
    const named = claudeRow(entry, store, { nameModels: true })?.reason;
    const plain = claudeRow(entry, store)?.reason;
    expect(named?.startsWith(start(name))).toBe(true);
    expect(plain?.startsWith(start(entry))).toBe(true);
    expect(named).not.toContain("Nothing was started");
    expect(named?.replace(start(name), "")).toBe(plain?.replace(start(entry), ""));
  });

  it("describes the account used only when picked before another that needs one change too", () => {
    writeTeam(["openai-codex:other", PLAN]);
    const store = storeWith({
      operatorDisabled: { "openai-codex:other": { setAt: 1 } },
      accountPlace: { ...ALL_ON, [PLAN]: "not_routable" },
    });
    expect(claudeRow(GPT, store)?.reason).toContain(KEPT_FOR_PICK_START);
  });
});

describe("a pool that has to change", () => {
  it("has Chat switched off", () => {
    writeTeam([PLAN], { disabledKinds: { chat: true } });
    expect(claudeRow(GPT, storeWith())?.reason).toMatch(
      /Chat is switched off for this pool: switch it on in the pool's Advanced section \(Admin, Accounts & Pools\), or choose another pool\.$/u,
    );
    writeTeam([PLAN]);
    expect(claudeRow(GPT, storeWith())?.eligible).toBe(true);
  });

  it("holds no account of the model's provider", () => {
    writeTeam([KEY]);
    expect(claudeRow(GPT, storeWith())?.reason).toMatch(
      /Add an account for ChatGPT subscription models to the pool \(Admin, Accounts & Pools\), or choose another pool or model\.$/u,
    );
    writeTeam([KEY, PLAN]);
    expect(claudeRow(GPT, storeWith())?.eligible).toBe(true);
  });

  it("holds only a key that bills for the harness's own models, and is not told to switch Chat on", () => {
    writeTeam(["anthropic:key"]);
    const place = { ...ALL_ON, "anthropic:key": "not_routable" as const };
    for (const accountPlace of [ALL_ON, place]) {
      const reason = claudeRow("anthropic/claude-opus-5-6", storeWith({ accountPlace }))?.reason;
      expect(reason).toContain(
        "Claude Code runs Claude models only on a sign-in or a plan, never on a key that bills.",
      );
      expect(reason).toContain("Add a sign-in to the pool");
      expect(reason).not.toContain("Chat on");
    }
  });

  it("does not hold the account named with the model, whose id is left out", () => {
    writeTeam([PLAN]);
    const reason = claudeRow(`${GPT}@openai-codex:other`, storeWith())?.reason;
    expect(reason).toContain("The account named with the model is not in this pool for this model: take it out");
    expect(reason).not.toContain("openai-codex:other");
    expect(claudeRow(GPT, storeWith())?.eligible).toBe(true);
  });
});

describe("no account pool set", () => {
  it("names the list of an Antigravity agent, and the pool pick that lets the chat start", async () => {
    await antigravityAgent();
    const asked = { agentId: "agy", poolId: undefined };
    const row = claudeRow(GPT, storeWith(), asked);
    expect(row?.reason).toBe(
      `No usable account in Antigravity CLI's account list or among Claude Code's own sign-ins in Default Pool can serve ${GPT} on Claude Code. ` +
        "No account pool is set: in a new chat, choose Arc under Run on, pick a pool that has such an account beside the model, then choose Claude Code. Where no pool can be picked, run the model on Arc.",
    );
    expect(claudeRow(GPT, storeWith(), { ...asked, forAgent: true })?.reason).toContain(
      "ask a person to start this chat with one that has such an account",
    );
    expect(claudeRow(GPT, storeWith(), { ...asked, poolId: "default" })?.eligible).toBe(true);
  });

  it.each([
    ["its agent's own list, with Chat on", "claude", "routable"],
    ["its agent's own list, with Chat off", "claude", "not_routable"],
    ["OpenCode's own list", "opencode", "not_routable"],
  ] as const)("asks for a pool, not for Chat, when a key has no yes in %s", async (_where, own, place) => {
    const model = "anthropic/claude-opus-5-6";
    await setAgentHarness({ ...defaultAgentHarnessRow("own-list", own), reach: "computer" });
    writeHarnessPoolValue(own, { accounts: [{ profileId: "anthropic:key" }] });
    const asked = { agentId: "own-list", poolId: undefined };
    const store = storeWith({ accountPlace: { ...ALL_ON, "anthropic:key": place } });
    const row = rowOf("opencode", model, store, asked);
    expect(row).toMatchObject({ eligible: false, code: "pool_no_usable_account" });
    expect(row?.reason).toContain("choose one that has such an account in the agent's settings (Account pool).");
    expect(row?.reason).not.toMatch(/Chat on|on for chat/u);
    writeTeam(["anthropic:key"]);
    writeAgentPool("own-list", "team");
    expect(rowOf("opencode", model, storeWith(), asked)?.eligible).toBe(true);
  });
});

describe("a key whose last step of adding is open", () => {
  /** A real store in a folder of the case's own. */
  async function withStoredAccounts(run: (agentDir: string) => Promise<void>): Promise<void> {
    const agentDir = path.join(scratch, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    // Decided once per process, by whichever test reads a store first: decided again, each case has a store of its own.
    expect(recheckAuthSingleStoreEnabled()).toBe(false);
    try {
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles: {} }), "utf8");
      await run(agentDir);
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (savedSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
      }
      recheckAuthSingleStoreEnabled();
    }
  }

  it("waits for the answer in its window while that asks whether it is on a plan, and serves once answered", async () => {
    await withStoredAccounts(async (agentDir) => {
      const id = "cloud-ollama:default";
      const credential = { type: "api_key" as const, provider: "cloud-ollama", key: "fixture" }; // secret-scan-ok: test fixture
      await upsertAuthProfileWithLock({
        profileId: id,
        credential,
        agentDir,
        holdBillingUses: true,
        holdEveryUse: true,
      });
      writeTeam([id]);
      const row = () => claudeRow("cloud-ollama/deepseek-v4-pro", ensureAuthProfileStore(agentDir));
      expect(row()?.reason).toContain(
        "An account that could serve it waits for your answer about its plan, in its window. To use it, answer there with Chat switched on and choose “Use automatically” (Admin → Accounts & Pools).",
      );
      const open = ensureAuthProfileStore(agentDir);
      expect(
        claudeRow("cloud-ollama/deepseek-v4-pro", { ...open, operatorDisabled: { [id]: { setAt: 1 } } })?.reason,
      ).toContain(
        "One that could is turned off and waits for your answer about its plan. To use it, turn it back on and answer in its window, with Chat switched on, by choosing “Use automatically” (Admin, Accounts & Pools).",
      );
      await confirmAccountPlaces({
        profileId: id,
        places: { chat: "routable" },
        via: "page",
        accountPlan: true,
        agentDir,
      });
      expect(row()?.eligible).toBe(true);
    });
  });

  it.each([
    [
      "Allow",
      (agentDir: string) =>
        confirmAccountPlaces({ profileId: KEY, places: { chat: "routable" }, via: "add", agentDir }),
    ],
    [
      "the Chat switch in its Used for panel",
      (agentDir: string) => placeAccountForKind({ profileId: KEY, place: "routable", yes: { via: "page" }, agentDir }),
    ],
  ] as const)("serves once the operator answers it with %s", async (_with, answer) => {
    await withStoredAccounts(async (agentDir) => {
      const credential = { type: "api_key" as const, provider: "openai", key: "fixture" }; // secret-scan-ok: test fixture
      await upsertAuthProfileWithLock({ profileId: KEY, credential, agentDir, holdBillingUses: true });
      writeTeam([KEY]);
      const row = () => claudeRow(BILLED_GPT, ensureAuthProfileStore(agentDir));
      const says =
        'To use it, click Allow on it, switch Chat on there and choose "Use automatically" (Admin, Accounts & Pools).';
      expect(row()?.reason).toContain(says);
      await answer(agentDir);
      expect(row()?.eligible).toBe(true);
    });
  });
});

describe("what no change to the account or the pool helps", () => {
  it("asks for another account when the only one serves no model behind its router", () => {
    const id = "openai-codex:via:cliproxy:a1";
    const copy = {
      type: "api_key",
      provider: "openai-codex",
      key: "fixture", // secret-scan-ok: test fixture
      accountKind: "subscription",
      servedModels: [],
      servedKinds: ["chat"],
      display: { status: "not_serving" },
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "r", label: "Router" },
    } satisfies AuthProfileStore["profiles"][string];
    writeTeam([id]);
    const store = storeWith({ profiles: { [id]: copy }, arcUse: { [id]: { allowed: false, by: "operator", at: AT } } });
    const reason = claudeRow(GPT, store)?.reason;
    expect(reason).toContain("Add an account for ChatGPT subscription models to the pool");
    expect(reason).not.toContain("Use in Arc");
  });

  it("asks for another account when the sign-in's provider is retired", () => {
    const id = "google-gemini-cli:old";
    writeTeam([id]);
    const store = storeWith({ profiles: { [id]: { ...signIn, provider: "google-gemini-cli" } } });
    const reason = claudeRow("google-gemini-cli/gemini-4-neon", store)?.reason;
    expect(reason).toContain("Add an account for Gemini models to the pool");
    expect(reason).not.toContain("extension");
  });

  it("asks for a pool, not to connect it again, when the one listed is a sign-in held on a computer", async () => {
    await antigravityAgent();
    const id = "google-antigravity:node-dev-box-0001";
    writeHarnessPoolValue("antigravity", { accounts: [{ profileId: id }] });
    const onComputer: AuthProfileStore["profiles"][string] = {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-dev-box-0001",
      status: "signed-in",
      statusAt: 1,
    };
    const store = storeWith({ profiles: { [id]: onComputer } });
    const reason = claudeRow("google-antigravity/gemini-4-neon", store, { agentId: "agy", poolId: undefined })?.reason;
    expect(reason).toContain("No usable account in Antigravity CLI's account list");
    expect(reason).toContain("No account pool is set");
    expect(reason).not.toMatch(/One that could|connect it again/u);
  });

  it("asks for another model when its provider never uses a key", () => {
    const id = "anthropic-vertex:key";
    const credential = { type: "api_key" as const, provider: "anthropic-vertex", key: "fixture" }; // secret-scan-ok: test fixture
    writeTeam([id]);
    const store = storeWith({ profiles: { [id]: credential }, accountPlace: { [id]: "routable" } });
    expect(claudeRow("anthropic-vertex/claude-opus-5-6", store)?.reason).toMatch(
      /Claude on Vertex AI uses this computer's Google Cloud login, not an API key\. Choose another model\.$/u,
    );
  });

  it("asks for another pool when the one picked can't be found", () => {
    expect(claudeRow(GPT, storeWith(), { poolId: "gone" })?.reason).toMatch(
      /in account pool "gone" can serve .* The pool can't be found: choose another pool or model\.$/u,
    );
  });
});

describe("a sandboxed or outside caller", () => {
  it("is told what was read and to ask the operator, and nothing of the account or its settings", async () => {
    writeTeam([PLAN], { disabledKinds: { chat: true } });
    const store = storeWith({ arcUse: { [PLAN]: { allowed: false, by: "operator", at: AT } } });
    const said = `No usable account in account pool "Team" can serve ${GPT} on Claude Code. Ask the operator.`;
    const redacted = { redactSignInLocations: true };
    expect(claudeRow(GPT, store, redacted)?.reason).toBe(said);
    const start = (agentId: string) =>
      resolveSessionStartTarget({
        agentId,
        cfg: {},
        requestedHarness: "claude",
        requestedModel: GPT,
        poolScope: { sessionPoolId: "team", sessionPoolAssignedBy: "operator" },
        store,
        forAgent: true,
        ...redacted,
      });
    expect(await start("coder")).toMatchObject({ kind: "refused", error: `${said} Nothing was started.` });
    await antigravityAgent();
    const noPool = claudeRow(GPT, storeWith(), { agentId: "agy", poolId: undefined, ...redacted });
    expect(noPool?.reason).toMatch(/ on Claude Code\. Ask the operator\.$/u);
  });
});
