/**
 * A Claude model on a harness other than Arc and Claude Code, and a model Antigravity CLI does not list: what the Run
 * on menus' check says and what the start of a chat does, by one rule. The usage readings are made by the real usage
 * coordinator from a stand-in for Anthropic's usage endpoint, so no account is called.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { credentialIdentity } from "../../gateway/harness-pool/credential-identity.js";
import { openHarnessPool } from "../../gateway/harness-pool/pool.js";
import { readHarnessSessionCandidates } from "../../gateway/harness-pool/session-profile.js";
import { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } from "../../infra/provider-usage.load.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { createProviderUsageFetch, makeResponse } from "../../test-utils/provider-usage-fetch.js";
import { spawnAcpDirect } from "../acp-spawn.js";
import { billingPhraseOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { openHarnessAgentChat } from "./open-chat.js";
import {
  CLAUDE_SIGN_IN_REFUSAL,
  CLAUDE_SIGN_IN_REFUSAL_KEY_OFF,
  CLAUDE_SIGN_IN_WARNING,
  claudeModelsToRun,
  claudeRunOnVerdict,
  OWN_MODEL_WARNING,
} from "./run-on-model-verdict.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

// The accounts a door reads when it is handed no store.
const held = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as unknown }));
vi.mock("../auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles.js")>()),
  ensureAuthProfileStore: () => held.store,
}));
vi.mock("../team-chat/start-harness.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../team-chat/start-harness.js")>();
  return { ...actual, startHarnessTeammate: vi.fn(actual.startHarnessTeammate) };
});
vi.mock("../../gateway/harness-pool/session-profile.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../gateway/harness-pool/session-profile.js")>();
  return { ...actual, readHarnessSessionCandidates: vi.fn(actual.readHarnessSessionCandidates) };
});
// The spawn's first step after its checks: it stops there, with nothing created.
const PAST_THE_CHECKS = "past the checks";
vi.mock("../acp-spawn-cwd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp-spawn-cwd.js")>()),
  ensureAcpSpawnCwd: async () => ({ ok: false, error: "past the checks" }),
}));

const NOW = Date.now();
const MINUTE = 60_000;
const CLAUDE_MODEL = "anthropic/claude-opus-5-5";
const SIGN_IN = "anthropic:plan";
const SECOND_SIGN_IN = "anthropic:second";
const API_KEY = "anthropic:key"; // secret-scan-ok: account id in a unit test
const ROUTER_SIGN_IN = "anthropic:via:cliproxy:a1";
const STARTER = "agent:main:aa:run-on-starter";
const OTHER_HARNESSES = ["codex", "kimi", "copilot"] as const;
const NO_FAMILY = { familyHarnessesOf: () => [] };

const signIn: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "anthropic",
  access: "tok-a",
  refresh: "ref-a",
  expires: NOW + 60 * MINUTE,
};
const apiKey: AuthProfileStore["profiles"][string] = {
  type: "api_key",
  provider: "anthropic",
  key: "sk-ant-test-fixture", // secret-scan-ok: unit test fixture
};

const routerSignIn = {
  type: "api_key",
  provider: "anthropic",
  key: "router-client-key", // secret-scan-ok: inert unit fixture
  accountKind: "subscription",
  servedModels: ["claude-opus-5-5"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "idx-claude-1",
    label: "CLIProxyAPI",
  },
} satisfies AuthProfileStore["profiles"][string];
const credentials: Record<string, AuthProfileStore["profiles"][string]> = {
  [API_KEY]: apiKey,
  [ROUTER_SIGN_IN]: routerSignIn,
};

function storeOf(...ids: string[]): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(ids.map((id) => [id, credentials[id] ?? signIn])),
    accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
  };
}

const extraUsageOff = { extra_usage: { is_enabled: false } };
const extraUsageOn = { extra_usage: { is_enabled: true, utilization: 10 } };

/** One usage read of `profileId`, answered by a stand-in for Anthropic. */
async function readUsage(profileId: string, body: object, opts: { status?: number; now?: number } = {}) {
  const usage = { five_hour: { utilization: 10, resets_at: new Date(NOW + 60 * MINUTE).toISOString() }, ...body };
  await loadProviderUsageSummary({
    now: opts.now ?? NOW,
    force: true,
    config: {},
    auth: [{ provider: "anthropic", token: `tok-${profileId}`, profileId, credentialType: "token" }], // secret-scan-ok: inert unit fixture
    fetch: createProviderUsageFetch(async () => makeResponse(opts.status ?? 200, usage)),
  });
}

function writePool(id: string, accountOrder: string[]): void {
  writeAccountPool({ id, name: id, isDefault: false, accountOrder, strategy: { kind: "inherit" } });
}

/** The agent's pool holds `ids`, in order. */
function poolOf(ids: string[]): void {
  writePool("run-on-pool", ids);
  writeAgentPool("coder-a", "run-on-pool");
}

/** A rule for OpenCode's own scope that names `entry`. */
function openCodeRule(entry: string): void {
  writeRoutingTable({
    rules: [
      {
        id: "harness-opencode",
        when: [{ provider: "scope", value: "harness:opencode" }],
        use: { models: [entry] },
      },
    ],
  });
}

/** The menus' row for `harness`, for an agent with a settled pool, or for a rule with none. */
function rowOf(harness: ChainEntryHarness, store: AuthProfileStore, opts: { agentId?: string; now?: number } = {}) {
  const { agentId, now = NOW } = opts;
  const result = eligibleHarnessesForEntry(
    { cfg: {}, entry: CLAUDE_MODEL, store, now, ...(agentId ? { agentId } : {}) },
    NO_FAMILY,
  );
  return result.harnesses.find((row) => row.harness === harness);
}

/** A chat started on `harness` with the Claude model picked for it. */
function start(harness: ChainEntryHarness, store: AuthProfileStore, now = NOW) {
  return resolveSessionStartTarget(
    { agentId: "coder-a", cfg: {}, requestedHarness: harness, judgeModel: { picked: CLAUDE_MODEL }, store, now },
    NO_FAMILY,
  );
}

const refusedRow = {
  harness: "opencode",
  eligible: false,
  code: "claude_sign_in_no_extra_usage",
  reason: CLAUDE_SIGN_IN_REFUSAL,
};
const warned = (harness: ChainEntryHarness) => ({ harness, eligible: true, warning: CLAUDE_SIGN_IN_WARNING });
const agent = { agentId: "coder-a" };

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "run-on-model-verdict-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
  resetProviderUsageSummaryCacheForTests();
  await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "computer" });
});

afterEach(() => {
  held.store = { version: 1, profiles: {} };
  clearVirtualAccountAdaptersForTests();
  clearRuntimeConfigSnapshot();
  resetProviderUsageSummaryCacheForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a Claude model on OpenCode", () => {
  it.each([
    ["off", extraUsageOff],
    ["at its spend limit", { extra_usage: { is_enabled: true, spend_limit_reached: true } }],
  ])("is refused by the check and the start when every sign-in's extra usage is %s", async (_state, usage) => {
    poolOf([SIGN_IN, SECOND_SIGN_IN]);
    await readUsage(SIGN_IN, usage);
    await readUsage(SECOND_SIGN_IN, usage);
    const store = storeOf(SIGN_IN, SECOND_SIGN_IN);
    expect(rowOf("opencode", store, agent)).toEqual(refusedRow);
    expect(await start("opencode", store)).toMatchObject({
      kind: "refused",
      code: "claude_sign_in_no_extra_usage",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
  });

  it("starts nothing when a person opens a chat on it with the model picked", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const initialize = vi.fn(async () => {});
    const opening = await openHarnessAgentChat(
      {
        cfg: { acp: { enabled: true } },
        sessionKey: "agent:coder-a:acp:22222222-2222-4222-8222-222222222222",
        readEntry: () => undefined,
        byPerson: true,
        requestedHarness: "opencode",
        model: CLAUDE_MODEL,
      },
      { initialize, store: storeOf(SIGN_IN) },
    );
    expect(opening).toMatchObject({ kind: "refused", message: CLAUDE_SIGN_IN_REFUSAL });
    expect(initialize).not.toHaveBeenCalled();
  });

  it("is refused at the start of an OpenCode agent whose routing rule names the model", async () => {
    poolOf([SIGN_IN]);
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer" });
    openCodeRule(CLAUDE_MODEL);
    await readUsage(SIGN_IN, extraUsageOff);
    const params = { agentId: "coder-a", cfg: {}, judgeModel: {}, store: storeOf(SIGN_IN), now: NOW };
    expect(await resolveSessionStartTarget(params, NO_FAMILY)).toMatchObject({
      kind: "refused",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
  });

  it("is refused at the start of an OpenCode agent whose own routing profile names the model", async () => {
    poolOf([SIGN_IN]);
    const row = { ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer" as const };
    await setAgentHarness({ ...row, routingProfile: "claude-list" });
    writeRoutingTable({ lists: { "claude-list": { label: "Claude", models: [CLAUDE_MODEL] } }, rules: [] });
    await readUsage(SIGN_IN, extraUsageOff);
    const params = { agentId: "coder-a", cfg: {}, judgeModel: {}, store: storeOf(SIGN_IN), now: NOW };
    expect(await resolveSessionStartTarget(params, NO_FAMILY)).toMatchObject({
      kind: "refused",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
  });

  it("is refused when the agent's own routing profile names a sign-in that is used only when picked", async () => {
    poolOf([SIGN_IN, SECOND_SIGN_IN]);
    const row = { ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer" as const };
    await setAgentHarness({ ...row, routingProfile: "claude-list" });
    const models = [`${CLAUDE_MODEL}@${SIGN_IN}`];
    writeRoutingTable({ lists: { "claude-list": { label: "Claude", models } }, rules: [] });
    await readUsage(SIGN_IN, extraUsageOff);
    const store: AuthProfileStore = {
      ...storeOf(SIGN_IN, SECOND_SIGN_IN),
      accountPlace: { [SIGN_IN]: "not_routable", [SECOND_SIGN_IN]: "routable" },
    };
    const params = { agentId: "coder-a", cfg: {}, judgeModel: {}, store, now: NOW };
    expect(await resolveSessionStartTarget(params, NO_FAMILY)).toMatchObject({
      kind: "refused",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
  });

  it("starts when the agent's own routing profile also names a sign-in used only when picked that could pay", async () => {
    poolOf([SIGN_IN, SECOND_SIGN_IN]);
    const row = { ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer" as const };
    await setAgentHarness({ ...row, routingProfile: "claude-list" });
    const models = [`${CLAUDE_MODEL}@${SIGN_IN}`, `${CLAUDE_MODEL}@${SECOND_SIGN_IN}`];
    writeRoutingTable({ lists: { "claude-list": { label: "Claude", models } }, rules: [] });
    await readUsage(SIGN_IN, extraUsageOff);
    await readUsage(SECOND_SIGN_IN, extraUsageOn);
    const store: AuthProfileStore = {
      ...storeOf(SIGN_IN, SECOND_SIGN_IN),
      accountPlace: { [SIGN_IN]: "routable", [SECOND_SIGN_IN]: "not_routable" },
    };
    const params = { agentId: "coder-a", cfg: {}, judgeModel: {}, store, now: NOW };
    expect(await resolveSessionStartTarget(params, NO_FAMILY)).toMatchObject({
      kind: "target",
      target: { harness: "opencode" },
    });
  });

  it.each([
    ["extra usage is on", async () => await readUsage(SIGN_IN, extraUsageOn), NOW],
    [
      "extra usage is on with a disabled reason",
      async () => await readUsage(SIGN_IN, { extra_usage: { is_enabled: true, disabled_reason: "some_reason" } }),
      NOW,
    ],
    [
      "extra usage is on and fully used",
      async () => await readUsage(SIGN_IN, { extra_usage: { is_enabled: true, utilization: 100 } }),
      NOW,
    ],
    ["there is no reading", async () => {}, NOW],
    ["the reading does not say", async () => await readUsage(SIGN_IN, {}), NOW],
    ["the reading is past its refresh time", async () => await readUsage(SIGN_IN, extraUsageOff), NOW + 11 * MINUTE],
    [
      "the last refresh failed",
      async () => {
        await readUsage(SIGN_IN, extraUsageOff);
        await readUsage(SIGN_IN, {}, { status: 500, now: NOW + MINUTE });
      },
      NOW + MINUTE,
    ],
  ])("is offered with the warning, and starts, when %s", async (_when, read, now) => {
    poolOf([SIGN_IN]);
    await read();
    const store = storeOf(SIGN_IN);
    expect(rowOf("opencode", store, { ...agent, now })).toEqual(warned("opencode"));
    expect(await start("opencode", store, now)).toMatchObject({ kind: "target", target: { harness: "opencode" } });
  });

  it("is offered with the warning when only one of two sign-ins is known to have no extra usage", async () => {
    poolOf([SIGN_IN, SECOND_SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const store = storeOf(SIGN_IN, SECOND_SIGN_IN);
    expect(rowOf("opencode", store, agent)).toEqual(warned("opencode"));
    expect((await start("opencode", store)).kind).toBe("target");
  });

  it("is offered with the warning when an API key beside the sign-in could pay", async () => {
    poolOf([SIGN_IN, API_KEY]);
    await readUsage(SIGN_IN, extraUsageOff);
    const store = storeOf(SIGN_IN, API_KEY);
    expect(rowOf("opencode", store, agent)).toEqual(warned("opencode"));
    expect((await start("opencode", store)).kind).toBe("target");
  });

  it("is offered with the warning when the API key beside the sign-in is resting", async () => {
    poolOf([SIGN_IN, API_KEY]);
    await readUsage(SIGN_IN, extraUsageOff);
    const resting = { usageCooldownUntil: NOW + 60 * MINUTE, usageCooldownReason: "rate-limit-burst" };
    const store: AuthProfileStore = { ...storeOf(SIGN_IN, API_KEY), usageStats: { [API_KEY]: resting } };
    expect(rowOf("opencode", store, agent)).toEqual(warned("opencode"));
    expect((await start("opencode", store)).kind).toBe("target");
  });

  it("is offered with the warning on a sign-in behind a router, whatever its reading says", async () => {
    registerVirtualAccountAdapter({
      id: "cliproxy",
      connectionHealth: () => ({ healthy: true }),
    } as unknown as VirtualAccountAdapter);
    poolOf([ROUTER_SIGN_IN]);
    await readUsage(ROUTER_SIGN_IN, extraUsageOff);
    const store = storeOf(ROUTER_SIGN_IN);
    expect(rowOf("opencode", store, agent)).toEqual(warned("opencode"));
    expect(rowOf("opencode", store)).toEqual(warned("opencode"));
    expect((await start("opencode", store)).kind).toBe("target");
  });

  it("judges an entry pinned to an account on the whole pool, as the session is given no account", async () => {
    poolOf([SIGN_IN, API_KEY]);
    await readUsage(SIGN_IN, extraUsageOff);
    const common = { cfg: {}, store: storeOf(SIGN_IN, API_KEY), now: NOW };
    const entry = `${CLAUDE_MODEL}@${SIGN_IN}`;
    for (const scope of [agent, { poolId: "run-on-pool" }, {}]) {
      const menu = eligibleHarnessesForEntry({ ...common, ...scope, entry }, NO_FAMILY);
      expect(menu.harnesses.find((row) => row.harness === "opencode")).toEqual(warned("opencode"));
    }
    // The start gets past this rule; what refuses it is that a switched start can't be held to the entry's account.
    const params = { ...common, ...agent, judgeModel: {}, routingEntries: [`${entry}[harness=opencode]`] };
    expect(await resolveSessionStartTarget(params, NO_FAMILY)).toMatchObject({
      kind: "refused",
      code: "entry_account_not_held",
    });
  });

  it.each([
    ["has no extra usage", `${CLAUDE_MODEL}@${SIGN_IN}`, extraUsageOff, "routable" as const],
    ["is used only when picked", `${CLAUDE_MODEL}@${SIGN_IN}`, extraUsageOn, "not_routable" as const],
    ["is named without a provider", `claude-opus-5-5@${SIGN_IN}`, extraUsageOff, "routable" as const],
  ])("ends the start at an entry whose named sign-in %s, not at a later one", async (_when, named, usage, place) => {
    poolOf([SIGN_IN, SECOND_SIGN_IN]);
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "computer", model: CLAUDE_MODEL });
    await readUsage(SIGN_IN, usage);
    await readUsage(SECOND_SIGN_IN, extraUsageOff);
    const store: AuthProfileStore = {
      ...storeOf(SIGN_IN, SECOND_SIGN_IN),
      accountPlace: { [SIGN_IN]: place, [SECOND_SIGN_IN]: "routable" },
    };
    const startOn = (first: string) =>
      resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg: {},
          judgeModel: {},
          routingEntries: [`${first}[harness=opencode]`, `${CLAUDE_MODEL}[harness=claude]`],
          store,
          now: NOW,
        },
        NO_FAMILY,
      );
    expect(await startOn(named)).toMatchObject({ kind: "refused", code: "entry_account_not_held" });
    // With no account named, the same refusal goes on to the next entry.
    expect(await startOn(CLAUDE_MODEL)).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });

  it.each([
    ["with its harness", `${CLAUDE_MODEL}@${SIGN_IN}[harness=opencode]`],
    ["without a harness", `${CLAUDE_MODEL}@${SIGN_IN}`],
    ["without a provider", `claude-opus-5-5@${SIGN_IN}[harness=opencode]`],
  ])("ends an OpenCode agent's start at its own harness's entry that names an account, %s", async (_how, named) => {
    poolOf([SIGN_IN]);
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer", model: CLAUDE_MODEL });
    await readUsage(SIGN_IN, extraUsageOff);
    const startOn = (first: string) =>
      resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg: {},
          judgeModel: {},
          routingEntries: [first, `${CLAUDE_MODEL}[harness=claude]`],
          store: storeOf(SIGN_IN),
          now: NOW,
        },
        NO_FAMILY,
      );
    const ended = await startOn(named);
    expect(ended).toMatchObject({ kind: "refused", code: "claude_sign_in_no_extra_usage" });
    const said = ended.kind === "refused" ? ended.error : "";
    expect(said).toContain(CLAUDE_SIGN_IN_REFUSAL);
    expect(said).toContain("names an account, so no later entry was tried in its place");
    expect(said).not.toContain("moves");
    expect(said).not.toContain(SIGN_IN);
    // With no account named, the same refusal goes on to the next entry.
    expect(await startOn(named.replace(`@${SIGN_IN}`, ""))).toMatchObject({
      kind: "target",
      target: { harness: "claude" },
    });
  });

  it("is judged for an agent with no pool on the accounts that pay there: a key of its own list only when on for chat", async () => {
    const store = storeOf(SIGN_IN, API_KEY);
    const phrase = billingPhraseOfStoredProfile(store, API_KEY);
    const yes = { at: NOW, via: "page", phrase, fingerprint: credentialIdentity(store, API_KEY) };
    writeHarnessPoolValue("claude", { accounts: [{ profileId: SIGN_IN }, { profileId: API_KEY, yes }] });
    await readUsage(SIGN_IN, extraUsageOff);
    const caller = { keyId: "ak_1", sessionKey: "agent:coder-a:acp:one", harness: "opencode", agentId: "coder-a" };
    const paying = (accounts: AuthProfileStore) =>
      openHarnessPool({
        apiKeyId: caller.keyId,
        provider: "anthropic",
        caller,
        store: () => accounts,
        personsOwnChat: true,
      }).walkOptions.listed;
    expect(paying(store)).toEqual([SIGN_IN, API_KEY]);
    expect(rowOf("opencode", store, agent)).toEqual(warned("opencode"));
    expect((await start("opencode", store)).kind).toBe("target");
    // Off for chat, the key's yes is for Claude Code's list alone.
    const keyOff: AuthProfileStore = { ...store, accountPlace: { ...store.accountPlace, [API_KEY]: "not_routable" } };
    expect(paying(keyOff)).toEqual([SIGN_IN]);
    expect(rowOf("opencode", keyOff, agent)).toEqual({ ...refusedRow, reason: CLAUDE_SIGN_IN_REFUSAL_KEY_OFF });
    expect(await start("opencode", keyOff)).toMatchObject({ kind: "refused", error: CLAUDE_SIGN_IN_REFUSAL_KEY_OFF });
  });

  it.each(["opencode", "claude"] as const)(
    "names a key of %s's own list to turn on, and starts once it is",
    async (own) => {
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", own), reach: "computer" });
      writeHarnessPoolValue(own, { accounts: [{ profileId: SIGN_IN }, { profileId: API_KEY }] });
      await readUsage(SIGN_IN, extraUsageOff);
      const stored = storeOf(SIGN_IN, API_KEY);
      const placed = (place: "routable" | "not_routable"): AuthProfileStore => ({
        ...stored,
        accountPlace: { ...stored.accountPlace, [API_KEY]: place },
      });
      const off = placed("not_routable");
      expect(rowOf("opencode", off, agent)).toEqual({ ...refusedRow, reason: CLAUDE_SIGN_IN_REFUSAL_KEY_OFF });
      expect(await start("opencode", off)).toMatchObject({ kind: "refused", error: CLAUDE_SIGN_IN_REFUSAL_KEY_OFF });
      expect((await start("opencode", placed("routable"))).kind).toBe("target");
    },
  );

  it("names the key to turn on in an account pool, but not one the operator paused", async () => {
    poolOf([SIGN_IN, API_KEY]);
    await readUsage(SIGN_IN, extraUsageOff);
    const stored = storeOf(SIGN_IN, API_KEY);
    const store: AuthProfileStore = { ...stored, accountPlace: { ...stored.accountPlace, [API_KEY]: "not_routable" } };
    expect(await start("opencode", store)).toMatchObject({ kind: "refused", error: CLAUDE_SIGN_IN_REFUSAL_KEY_OFF });
    const paused: AuthProfileStore = { ...store, operatorDisabled: { [API_KEY]: { setAt: NOW - 1000 } } };
    expect(await start("opencode", paused)).toMatchObject({ kind: "refused", error: CLAUDE_SIGN_IN_REFUSAL });
  });

  it("is refused for a rule with no settled pool only when that holds whichever account pays", async () => {
    await readUsage(SIGN_IN, extraUsageOff);
    expect(rowOf("opencode", storeOf(SIGN_IN))).toEqual(refusedRow);
    expect(rowOf("opencode", storeOf(SIGN_IN, API_KEY))).toEqual(warned("opencode"));
    expect(rowOf("opencode", storeOf(SIGN_IN, SECOND_SIGN_IN))).toEqual(warned("opencode"));
  });
});

describe("a Claude model on the other harnesses", () => {
  it.each(OTHER_HARNESSES)("is offered on %s with the warning, and starts, on any reading", async (harness) => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const store = storeOf(SIGN_IN);
    expect(rowOf(harness, store, agent)).toEqual(warned(harness));
    expect(rowOf(harness, store)).toEqual(warned(harness));
    expect(await start(harness, store)).toMatchObject({ kind: "target", target: { harness } });
  });

  it.each(["opencode", ...OTHER_HARNESSES] as const)("has no warning on %s with only an API key", async (harness) => {
    poolOf([API_KEY]);
    const store = storeOf(API_KEY);
    expect(rowOf(harness, store, agent)).toEqual({ harness, eligible: true });
    expect(rowOf(harness, store)).toEqual({ harness, eligible: true });
    expect((await start(harness, store)).kind).toBe("target");
  });

  it("never changes Arc and Claude Code on the same sign-in", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const store = storeOf(SIGN_IN);
    for (const harness of ["arc", "claude"] as const) {
      expect(rowOf(harness, store, agent)).toEqual({ harness, eligible: true });
      expect(rowOf(harness, store)).toEqual({ harness, eligible: true });
    }
    expect(claudeModelsToRun({ harness: "claude", cfg: {}, named: CLAUDE_MODEL })).toEqual([]);
    expect((await start("arc", store)).kind).toBe("native");
    expect(await start("claude", store)).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });
});

describe("the reads behind the rule", () => {
  const params = { harness: "opencode", cfg: {}, now: NOW } as const;

  it("reads no profile and no account for a named model of another provider", () => {
    vi.mocked(readHarnessSessionCandidates).mockClear();
    const accounts = vi.fn(() => ({ store: storeOf(SIGN_IN) }));
    expect(claudeRunOnVerdict({ ...params, named: "kimi/kimi-for-coding", accounts })).toEqual({ ok: true });
    expect(readHarnessSessionCandidates).not.toHaveBeenCalled();
    expect(accounts).not.toHaveBeenCalled();
  });

  it("gives the warning, never a refusal or an error, when the accounts cannot be read", () => {
    const accounts = () => {
      throw new Error("unreadable");
    };
    expect(claudeRunOnVerdict({ ...params, named: CLAUDE_MODEL, accounts })).toEqual({
      ok: true,
      warning: CLAUDE_SIGN_IN_WARNING,
    });
  });
});

describe("a teammate start on OpenCode", () => {
  const config = { acp: { enabled: true } };
  let projectId = "";

  /** The agent's own pool has only a sign-in without extra usage; its starter's has an API key. */
  beforeEach(async () => {
    poolOf([SIGN_IN]);
    writePool("starter-pool", [API_KEY]);
    writeAgentPool("main", "starter-pool");
    const pools = { defaultPoolId: "run-on-pool", allowedPools: ["run-on-pool", "starter-pool"] };
    projectId = createProject({ name: "Teammate Project", ...pools }).id;
    setSessionProjectId(STARTER, projectId);
    await readUsage(SIGN_IN, extraUsageOff);
    held.store = storeOf(SIGN_IN, API_KEY);
    setRuntimeConfigSnapshot(config);
  });

  const work = { agentId: "coder-a", title: "Task", message: "Do work", runOn: "opencode", model: CLAUDE_MODEL };
  const startDeps = (spawnWith: StartHarnessDeps["spawn"]): StartHarnessDeps => ({
    spawn: spawnWith,
    drives: () => true,
    mayStartHarness: async () => true,
    startOutsideRouting: async (_input, _options, run) => ({ result: await run() }),
    arcTeams: { read: () => undefined, write: async () => true },
    startProject: {
      resolveProject: () => projectId,
      projectName: () => "Teammate Project",
      memberAgents: () => new Set(["main", "coder-a"]),
      sessionProject: () => projectId,
    },
    models: async () => ({ agentId: "coder-a", harness: "opencode", models: [CLAUDE_MODEL], source: "arc" }),
    agentUse: { readFacts: async () => ({ kind: "untouched" }) },
    pinGate: { refusal: () => null, spend: () => true },
  });
  const spawn = () =>
    spawnAcpDirect(
      { task: "Do work", agentId: "coder-a", harness: "opencode", model: CLAUDE_MODEL, projectId },
      { agentSessionKey: STARTER },
    );

  it("is not judged on the agent's own pool before the spawn, by the tool or by the start", async () => {
    const poolScope = { agentId: "coder-a", projectId };
    const judged = { agentId: "coder-a", cfg: config, poolScope, judgeModel: { picked: CLAUDE_MODEL } };
    expect(await resolveSessionStartTarget({ ...judged, requestedHarness: "opencode" })).toMatchObject({
      kind: "refused",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });

    const spawned = vi.fn<StartHarnessDeps["spawn"]>(async () => ({
      status: "accepted",
      childSessionKey: "agent:coder-a:acp:55555555-5555-4555-8555-555555555555",
      runId: "run-1",
    }));
    const started = await startHarnessTeammate(
      { ...work, project: projectId },
      { agentSessionKey: STARTER, config },
      startDeps(spawned),
    );
    expect(started).toMatchObject({ status: "accepted", harness: "opencode" });
    expect(spawned).toHaveBeenCalledWith(
      expect.objectContaining({ harness: "opencode", model: CLAUDE_MODEL }),
      expect.anything(),
    );

    vi.mocked(startHarnessTeammate).mockClear();
    vi.mocked(startHarnessTeammate).mockResolvedValueOnce({ status: "accepted" });
    const tool = createTeammateTool({ agentSessionKey: STARTER, config });
    const answer = await tool.execute("call-1", { action: "start", ...work, project: projectId });
    expect(answer.details).toMatchObject({ status: "accepted" });
    expect(startHarnessTeammate).toHaveBeenCalledTimes(1);
  });

  it("goes ahead on the starter's pool, which has an API key", async () => {
    expect(await spawn()).toEqual({ status: "error", error: PAST_THE_CHECKS });
  });

  it("is refused for the model it names when the pool it inherits has only such a sign-in", async () => {
    writeAgentPool("main", "run-on-pool");
    expect(await spawn()).toEqual({ status: "error", error: CLAUDE_SIGN_IN_REFUSAL });
  });

  it("is judged when the harness is picked, and not when a routing entry chose it", async () => {
    writeAgentPool("main", "run-on-pool");
    const models = [`${CLAUDE_MODEL}[harness=opencode]`, `${CLAUDE_MODEL}[harness=claude]`];
    const when = [{ provider: "scope", value: "harness:claude" }];
    writeRoutingTable({ rules: [{ id: "opencode-then-claude", when, use: { models } }] });
    const startWith = (picks: { runOn?: string; model?: string }) =>
      startHarnessTeammate(
        { agentId: "coder-a", title: "Task", message: "Do work", project: projectId, ...picks },
        { agentSessionKey: STARTER, config },
        startDeps(spawnAcpDirect),
      );
    expect(await startWith({ runOn: "opencode", model: CLAUDE_MODEL })).toMatchObject({
      status: "error",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
    expect(await startWith({})).toMatchObject({ status: "error", error: PAST_THE_CHECKS });
  });

  it("stays on the entry its start checked when that entry names the agent's own harness", async () => {
    writeAgentPool("main", "run-on-pool");
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer", model: CLAUDE_MODEL });
    const models = [`${CLAUDE_MODEL}[harness=opencode]`, `${CLAUDE_MODEL}[harness=arc]`];
    const when = [{ provider: "scope", value: "harness:opencode" }];
    writeRoutingTable({ rules: [{ id: "opencode-then-arc", when, use: { models } }] });
    const started = await startHarnessTeammate(
      { agentId: "coder-a", title: "Task", message: "Do work", project: projectId },
      { agentSessionKey: STARTER, config },
      startDeps(spawnAcpDirect),
    );
    expect(started).toMatchObject({ status: "error", error: PAST_THE_CHECKS });
  });

  it("starts nothing when the starter's pool does not allow the harness its start checked", async () => {
    writeAccountPool({
      id: "starter-pool",
      name: "starter-pool",
      isDefault: false,
      accountOrder: [SIGN_IN],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer", model: CLAUDE_MODEL });
    const models = [`${CLAUDE_MODEL}[harness=opencode]`, `${CLAUDE_MODEL}[harness=claude]`];
    const when = [{ provider: "scope", value: "harness:opencode" }];
    writeRoutingTable({ rules: [{ id: "opencode-then-claude", when, use: { models } }] });
    const spawned = vi.fn<StartHarnessDeps["spawn"]>(spawnAcpDirect);
    const started = await startHarnessTeammate(
      { agentId: "coder-a", title: "Task", message: "Do work", project: projectId },
      { agentSessionKey: STARTER, config },
      startDeps(spawned),
    );
    expect(spawned).toHaveBeenCalledWith(expect.objectContaining({ harness: "opencode" }), expect.anything());
    expect(started).toMatchObject({ status: "error", error: expect.stringMatching(/does not allow OpenCode/i) });
  });

  it("goes ahead on a pool the operator picked for the starter outside the project's own", async () => {
    writeAgentPool("main", "run-on-pool");
    writePool("operator-pool", [API_KEY]);
    await SessionStore.mutate(resolveStorePath(undefined, { agentId: "main" }), STARTER, () => ({
      sessionId: "66666666-6666-4666-8666-666666666666",
      updatedAt: NOW,
      poolId: "operator-pool",
      poolAssignedBy: "operator",
    }));
    expect(await spawn()).toEqual({ status: "error", error: PAST_THE_CHECKS });
  });

  it("is judged on its own project's pool when the pool picked for its starter is another project's", async () => {
    writePool("operator-pool", [API_KEY]);
    await SessionStore.mutate(resolveStorePath(undefined, { agentId: "main" }), STARTER, () => ({
      sessionId: "77777777-7777-4777-8777-777777777777",
      updatedAt: NOW,
      poolId: "operator-pool",
      poolAssignedBy: "operator",
    }));
    const other = createProject({ name: "Other Project", defaultPoolId: "run-on-pool", allowedPools: ["run-on-pool"] });
    const task = { task: "Do work", agentId: "coder-a", harness: "opencode" as const, model: CLAUDE_MODEL };
    expect(await spawnAcpDirect({ ...task, projectId: other.id }, { agentSessionKey: STARTER })).toEqual({
      status: "error",
      error: CLAUDE_SIGN_IN_REFUSAL,
    });
  });

  it("checks a named harness on the pool the chat takes over from its starter, by the tool and the start", async () => {
    const spawned = vi.fn<StartHarnessDeps["spawn"]>(async () => ({
      status: "accepted",
      childSessionKey: "agent:coder-a:acp:88888888-8888-4888-8888-888888888888",
      runId: "run-1",
    }));
    const deps = startDeps(spawned);
    const models = vi.fn(deps.models);
    deps.models = models;
    const start = () =>
      startHarnessTeammate({ ...work, project: projectId }, { agentSessionKey: STARTER, config }, deps);
    const tool = createTeammateTool({ agentSessionKey: STARTER, config });
    const viaTool = async () =>
      (await tool.execute("call-1", { action: "start", ...work, project: "Teammate Project" })).details;
    const claudeOnly = (id: string, accountOrder: string[]) =>
      writeAccountPool({
        id,
        name: id,
        isDefault: false,
        accountOrder,
        strategy: { kind: "inherit" },
        allowedHarnesses: ["claude"],
      });

    // Only the agent's own pool leaves OpenCode out: the chat won't be on it.
    claudeOnly("run-on-pool", [SIGN_IN]);
    expect(await start()).toMatchObject({ status: "accepted", harness: "opencode" });
    const poolScope = expect.objectContaining({ projectId, sessionPoolId: "starter-pool" });
    expect(models).toHaveBeenCalledWith(expect.objectContaining({ poolScope }));
    vi.mocked(startHarnessTeammate).mockResolvedValueOnce({ status: "accepted" });
    expect(await viaTool()).toMatchObject({ status: "accepted" });

    // Only the starter's does: the chat would be on it, so nothing starts.
    spawned.mockClear();
    writeAccountPool({
      id: "run-on-pool",
      name: "run-on-pool",
      isDefault: false,
      accountOrder: [SIGN_IN],
      strategy: { kind: "inherit" },
      allowedHarnesses: null,
    });
    claudeOnly("starter-pool", [API_KEY]);
    const refused = { status: "error", error: expect.stringMatching(/does not allow OpenCode/i) };
    expect(await start()).toMatchObject(refused);
    expect(await viaTool()).toMatchObject(refused);
    expect(spawned).not.toHaveBeenCalled();
  });
});

describe("the start of a chat", () => {
  it.each([
    ["no extra usage", extraUsageOff, false],
    ["extra usage", extraUsageOn, true],
    ["no word on extra usage", {}, true],
  ])("agrees with the menus on OpenCode, picked directly or by an entry, with %s", async (_when, usage, runs) => {
    poolOf([SIGN_IN]);
    const project = createProject({ name: "Run On Project", defaultPoolId: "run-on-pool" });
    await readUsage(SIGN_IN, usage);
    const store = storeOf(SIGN_IN);
    const common = { agentId: "coder-a", cfg: {}, store, now: NOW };
    const menu = eligibleHarnessesForEntry({ ...common, projectId: project.id, entry: CLAUDE_MODEL }, NO_FAMILY);
    const row = menu.harnesses.find((candidate) => candidate.harness === "opencode");
    expect(row).toEqual(runs ? warned("opencode") : refusedRow);
    const poolScope = { projectId: project.id };
    for (const pick of [
      { requestedHarness: "opencode" as const, judgeModel: { picked: CLAUDE_MODEL } },
      { routingEntries: [`${CLAUDE_MODEL}[harness=opencode]`], judgeModel: {} },
    ]) {
      const decision = await resolveSessionStartTarget({ ...common, poolScope, ...pick }, NO_FAMILY);
      expect(decision).toMatchObject(
        runs ? { kind: "target", target: { harness: "opencode" } } : { kind: "refused", error: row?.reason },
      );
    }
  });

  it("goes ahead when nothing names a model, or the named one cannot be worked out", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const common = { agentId: "coder-a", cfg: {}, store: storeOf(SIGN_IN), now: NOW };
    const startWith = (picked?: string) =>
      resolveSessionStartTarget({ ...common, requestedHarness: "opencode", judgeModel: { picked } }, NO_FAMILY);
    expect(await startWith()).toMatchObject({ kind: "target", target: { harness: "opencode" } });
    openCodeRule(CLAUDE_MODEL);
    expect(await startWith()).toMatchObject({ kind: "refused", error: CLAUDE_SIGN_IN_REFUSAL });
    expect(await startWith("no-such-model")).toMatchObject({ kind: "target", target: { harness: "opencode" } });
  });

  it("decides the same target and pool whether or not a model is picked", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOn);
    const store = storeOf(SIGN_IN);
    const picked = await start("opencode", store);
    const plain = await resolveSessionStartTarget(
      { agentId: "coder-a", cfg: {}, requestedHarness: "opencode", judgeModel: {}, store, now: NOW },
      NO_FAMILY,
    );
    expect(picked).toMatchObject({ kind: "target", target: { settledPool: { poolId: "run-on-pool" } } });
    expect(picked).toEqual(plain);
  });

  it("goes on to the next routing entry after a refusal, in a chat that can run on Arc", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    const models = [`${CLAUDE_MODEL}[harness=opencode]`, `${CLAUDE_MODEL}[harness=arc]`];
    const when = [{ provider: "scope", value: "harness:claude" }];
    writeRoutingTable({ rules: [{ id: "opencode-then-arc", when, use: { models } }] });
    const opening = await openHarnessAgentChat(
      {
        cfg: {},
        sessionKey: "agent:coder-a:chat:77777777-7777-4777-8777-777777777777",
        readEntry: () => undefined,
        byPerson: true,
      },
      { initialize: async () => {}, store: storeOf(SIGN_IN) },
    );
    expect(opening).toEqual({ kind: "opened" });
  });

  it("judges and runs an OpenCode agent's own model, not a routing entry's it never runs", async () => {
    poolOf([SIGN_IN]);
    await readUsage(SIGN_IN, extraUsageOff);
    openCodeRule(`${CLAUDE_MODEL}[harness=opencode]`);
    const initialize = vi.fn(async (_params: { model?: string }) => {});
    const open = async (model: string, chat: string) => {
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "opencode"), reach: "computer", model });
      return await openHarnessAgentChat(
        {
          cfg: { acp: { enabled: true } },
          sessionKey: `agent:coder-a:acp:${chat}`,
          readEntry: () => undefined,
          byPerson: true,
        },
        { initialize, stampOperatorOrigin: async () => {}, store: storeOf(SIGN_IN) },
      );
    };
    const own = "kimi/kimi-for-coding";
    expect(await open(own, "33333333-3333-4333-8333-333333333333")).toEqual({ kind: "opened" });
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize.mock.calls[0]?.[0]).toMatchObject({ agent: "opencode", model: own });
    expect(await open(CLAUDE_MODEL, "44444444-4444-4444-8444-444444444444")).toMatchObject({
      kind: "refused",
      message: CLAUDE_SIGN_IN_REFUSAL,
    });
    expect(initialize).toHaveBeenCalledTimes(1);
  });
});

describe("Antigravity CLI", () => {
  it.each([
    ["with no settled pool", undefined],
    ["with a settled pool", "agy-pool"],
  ])("warns for a model it does not list, and not for one it does, %s", (_when, poolId) => {
    writeAccountPool({
      id: "agy-pool",
      name: "Agy Pool",
      isDefault: false,
      accountOrder: [SIGN_IN],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [machineSignInProfileId("node-dev-box-0001", "google-antigravity")],
    });
    const common = { cfg: {}, store: storeOf(SIGN_IN), now: NOW, ...(poolId ? { poolId } : {}) };
    const rowFor = (entry: string) => {
      const menu = eligibleHarnessesForEntry({ ...common, entry }, NO_FAMILY);
      return menu.harnesses.find((row) => row.harness === "antigravity");
    };
    expect(rowFor("antigravity/claude-opus-5-6")).toEqual({
      harness: "antigravity",
      eligible: true,
      warning: OWN_MODEL_WARNING,
    });
    for (const listed of ["antigravity/claude-opus-5-5", CLAUDE_MODEL]) {
      expect(rowFor(listed)).toEqual({ harness: "antigravity", eligible: true });
    }
  });
});
