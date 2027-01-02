/**
 * `routing.eligibleHarnesses` for an agent on a computer's own sign-in: it refuses what the start refuses, in the
 * start's own words, and nothing else. Every case asks the real handler and runs the real start route
 * (`routeHarnessSession`) on the same `auth-profiles.json`, `1p.db`, `routing.db` and quota cache.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "../../acp/control-plane/harness-endpoint.js";
import { readOwnSignInAccountFacts } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { OWN_SIGN_IN_CODE, withOwnSignInCheck } from "../../acp/control-plane/own-sign-in-check.js";
import type { AcpRuntime } from "../../acp/runtime/types.js";
import { openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { withPlainStart } from "../../agents/agent-harness/plain-start.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import { resetMachineQuotaCacheForTests, setCachedMachineQuotaEntry } from "../harness-pool/machine-quota-store.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { routingHandlers } from "./routing.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

type Client = GatewayRequestHandlerOptions["client"];
type Row = { harness: string; eligible: boolean; code?: string; reason?: string; warning?: string };

const NODE = "node-own-sign-in-01";
const MACHINE = "studio-box";
const AGENT = "agy-code";
const PROFILE = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const EXPECTED = "coder@example.test"; // pii-ok
const SEEN = "someone-else@example.test"; // pii-ok
const HOUR = 60 * 60_000;

const operatorWith = (scopes: string[]) =>
  ({
    connect: {
      client: { id: "player-one-control-ui", version: "1.0.0", platform: "web", mode: "ui" },
      role: "operator",
      scopes,
    },
  }) as unknown as Client;
const owner = operatorWith([READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE]);
const readOnlyOperator = operatorWith([READ_SCOPE]);
/** How an agent's tools reach the gateway, a sandboxed agent's included. */
const agentTool = {
  connect: {
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: "agent",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    },
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
  },
} as unknown as Client;

let stateDir = "";
let agentDir = "";
const saved: Record<string, string | undefined> = {};

function signIn(change: Record<string, unknown> = {}, metadata?: Record<string, string>) {
  return {
    type: "machine",
    provider: GOOGLE_ANTIGRAVITY_PROVIDER,
    nodeId: NODE,
    status: "signed-in",
    statusAt: Date.now() - 60_000,
    ...(metadata ? { metadata } : {}),
    ...change,
  };
}

function writeStore(account: Record<string, unknown> | undefined, rest: Record<string, unknown> = {}) {
  fs.mkdirSync(agentDir, { recursive: true });
  const profiles = account ? { [PROFILE]: account } : {};
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({ version: 1, profiles, ...rest }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
}

/** Gemini's 5-hour window at 2% left, below the default 3% hold, and the other models' quota untouched. */
function cacheLowGemini() {
  const now = Date.now();
  const bucket = (id: string, remainingPercent: number) => ({
    id,
    name: "Five Hour Limit Remaining",
    window: "5h",
    remainingFraction: remainingPercent / 100,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetAt: now + HOUR,
  });
  setCachedMachineQuotaEntry("antigravity", NODE, {
    status: "ok",
    observedAt: now - 60_000,
    readAt: now - 60_000,
    nextRefreshAt: now + 4 * 60_000,
    groups: [
      { id: "gemini", name: "Gemini Models", buckets: [bucket("gemini-5h", 2)] },
      { id: "claude-gpt", name: "Claude and GPT Models", buckets: [bucket("3p-5h", 80)] },
    ],
  });
}

function call(params: Record<string, unknown>, client: Client) {
  return new Promise<{ ok: boolean; payload?: unknown; error?: unknown }>((resolve) => {
    const asked = { agentId: AGENT, ...params };
    void routingHandlers["routing.eligibleHarnesses"]({
      req: { type: "req", id: "1", method: "routing.eligibleHarnesses", params: asked },
      params: asked,
      client,
      isWebchatConnect: () => false,
      respond: (ok: boolean, payload?: unknown, error?: unknown) => resolve({ ok, payload, error }),
      context: {} as GatewayRequestHandlerOptions["context"],
    });
  });
}

async function ask(params: Record<string, unknown> = {}, client: Client = owner): Promise<Row> {
  const res = await call(params, client);
  expect(res.ok).toBe(true);
  return (res.payload as { harnesses: Row[] }).harnesses.find((row) => row.harness === "antigravity")!;
}

/** What the start itself says: its refusal, or undefined when it goes on. */
async function startRefusal(): Promise<string | undefined> {
  try {
    await routeHarnessSession({
      cfg: {} as PlayerOneConfig,
      sessionKey: `agent:${AGENT}:acp:66666666-6666-4666-8666-666666666666`,
      agent: "antigravity",
      runtime: { routesThroughEndpoint: () => false } as unknown as AcpRuntime,
      deps: {
        routingAccount: vi.fn(async (): Promise<"routes"> => "routes"),
        wasRouted: vi.fn(async () => false),
        servedModels: vi.fn(async () => {
          throw new Error("never asked");
        }),
        ensureKey: vi.fn(async () => true),
        endKey: vi.fn(async () => {}),
        ownSignInAccount: readOwnSignInAccountFacts,
        turnIsOperator: () => true,
      } as unknown as HarnessEndpointDeps,
      starting: true,
      machine: MACHINE,
    });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

beforeEach(async () => {
  for (const key of [
    "PLAYER_ONE_HOME",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AUTH_SINGLE_STORE",
    "PLAYER_ONE_AGENT_DIR",
  ]) {
    saved[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-own-sign-in-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  flushRouterCaches();
  const provenance = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
  await changeMachine(MACHINE, () => ({
    write: { name: MACHINE, kind: "sidekick", nodeId: NODE, setup: [], notes: "", provenance },
    result: undefined,
  }));
  await setAgentHarness({ ...defaultAgentHarnessRow(AGENT, "antigravity"), machine: MACHINE, reach: "computer" });
});

afterEach(() => {
  resetMachineQuotaCacheForTests();
  resetHarnessSessionKeysForTests();
  resetRunTurnOriginsForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const parked = () => ({ operatorDisabled: { [PROFILE]: { setAt: Date.now() - 1_000 } } });
const resting = () => ({ usageStats: { [PROFILE]: { usageCooldownUntil: Date.now() + HOUR } } });
const drift = (more: Record<string, string> = {}) =>
  signIn(
    { email: EXPECTED },
    { identityAnchored: "1", seenEmail: SEEN, identityDriftAt: String(Date.now() - 1_000), ...more },
  );

describe("routing.eligibleHarnesses for an agent on a computer's own sign-in", () => {
  it.each([
    ["has expired", OWN_SIGN_IN_CODE.refused, () => writeStore(signIn({ status: "expired" }))],
    ["is turned off on Accounts & Pools", OWN_SIGN_IN_CODE.refused, () => writeStore(signIn(), parked())],
    [
      "was taken out of Antigravity CLI's account list",
      OWN_SIGN_IN_CODE.refused,
      () => {
        writeStore(signIn());
        writeHarnessPoolRecord("antigravity", { accounts: [], out: [PROFILE] });
      },
    ],
    [
      "Antigravity CLI's saved settings are damaged",
      OWN_SIGN_IN_CODE.refused,
      () => {
        writeStore(signIn());
        writeAccountPool({
          id: "own-pool",
          name: "Own Pool",
          isDefault: false,
          accountOrder: [],
          strategy: { kind: "inherit" },
          harnessSignInRefs: [PROFILE],
        });
        writeAgentPool(AGENT, "own-pool");
        openRoutingStoreHandle()
          ?.db.prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
          .run("harnessPool:antigravity", "{broken-json");
      },
    ],
    [`but ${SEEN} is signed in there now`, OWN_SIGN_IN_CODE.refused, () => writeStore(drift())],
    ["is at its limit until", OWN_SIGN_IN_CODE.resting, () => writeStore(signIn(), resting())],
    [
      "Gemini 5-hour quota on studio-box has 2% left",
      OWN_SIGN_IN_CODE.held,
      () => {
        writeStore(signIn());
        cacheLowGemini();
      },
    ],
  ])("refuses, as the start does, when the sign-in %s", async (words, code, arrange) => {
    arrange();
    const started = await startRefusal();
    expect(started).toContain(words);

    const row = await ask();
    expect(row).toMatchObject({ eligible: false, code });
    expect(row.reason).toContain(words);
    // The start's own sentence, only without its "was not started".
    expect(started?.toLowerCase()).toBe(`antigravity cli was not started: ${row.reason?.toLowerCase()}`);
  });

  it.each([
    ["lists its sign-in", [PROFILE]],
    ["never listed any", undefined],
  ])(
    "tells a hold on the agent's own model from its limit and a turned-off sign-in when its pool %s",
    async (_name, refs) => {
      writeAccountPool({
        id: "own-pool",
        name: "Own Pool",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
        ...(refs ? { harnessSignInRefs: refs } : {}),
      });
      writeAgentPool(AGENT, "own-pool");
      writeStore(signIn());
      expect(await ask()).toEqual({ harness: "antigravity", eligible: true, code: OWN_SIGN_IN_CODE.checked });
      cacheLowGemini();
      expect(await ask()).toMatchObject({ eligible: false, code: OWN_SIGN_IN_CODE.held });
      writeStore(signIn(), resting());
      expect(await ask()).toMatchObject({ eligible: false, code: OWN_SIGN_IN_CODE.resting });
      writeStore(signIn(), parked());
      expect(await ask()).toMatchObject({ eligible: false, code: OWN_SIGN_IN_CODE.refused });
    },
  );

  /** The answer when the start's decision has already refused the sign-in as the agent's pool lists it. */
  const refusedAsListed = async (code: string, entry?: string) => {
    const row = { harness: "antigravity" as const, eligible: false, code, reason: "The pool's own words." };
    const answer = await withOwnSignInCheck(
      { ...(entry ? { entry, model: entry } : {}), harnesses: [row] },
      { agentId: AGENT, forOperator: true },
    );
    return answer.harnesses[0];
  };

  it.each([
    ["pool_sign_in_resting", OWN_SIGN_IN_CODE.held, "has 2% left", () => cacheLowGemini()],
    ["pool_sign_in_resting", OWN_SIGN_IN_CODE.resting, "is at its limit", () => writeStore(signIn(), resting())],
    ["pool_sign_in_parked", OWN_SIGN_IN_CODE.refused, "is turned off", () => writeStore(signIn(), parked())],
    [
      "pool_sign_in_not_signed_in",
      OWN_SIGN_IN_CODE.refused,
      "has expired",
      () => writeStore(signIn({ status: "expired" })),
    ],
    ["pool_sign_in_none_usable", OWN_SIGN_IN_CODE.refused, SEEN, () => writeStore(drift())],
  ])("says why itself when the pool refused the sign-in first: %s, %s", async (listedAs, code, words, arrange) => {
    writeStore(signIn());
    arrange();
    const row = await refusedAsListed(listedAs);
    expect(row).toMatchObject({ eligible: false, code });
    expect(row.reason).toContain(words);
  });

  it("keeps a hold refused for the model that was named, too", async () => {
    writeStore(signIn());
    cacheLowGemini();
    expect(await refusedAsListed("pool_sign_in_resting", "antigravity/gemini-4-neon")).toMatchObject({
      eligible: false,
      code: OWN_SIGN_IN_CODE.held,
    });
  });

  it("never turns another refusal into a hold, or into one that could run", async () => {
    writeStore(signIn());
    cacheLowGemini();
    // An offline computer comes as `none_usable`: no other model would start there.
    for (const code of [
      "pool_sign_in_none_usable",
      "pool_sign_in_parked",
      "pool_sign_in_not_signed_in",
      "pool_sign_in_not_listed",
      "pool_sign_in_refs_unreadable",
      "pool_harness_not_allowed",
    ]) {
      expect(await refusedAsListed(code)).toMatchObject({ eligible: false, code, reason: "The pool's own words." });
    }
    resetMachineQuotaCacheForTests();
    const passed = await refusedAsListed("pool_sign_in_resting");
    expect(passed).toMatchObject({ eligible: false, code: "pool_sign_in_resting" });
    // Restored with another account seen: this check can't tell, and the refusal stands.
    writeStore(drift({ identityRecheckDue: "1" }));
    expect(await refusedAsListed("pool_sign_in_none_usable")).toMatchObject({
      eligible: false,
      code: "pool_sign_in_none_usable",
    });
  });

  it("says the check passed only when the start goes on, and changes nothing by asking", async () => {
    writeStore(signIn({ email: EXPECTED }, { identityAnchored: "1", seenEmail: EXPECTED }));
    const file = path.join(agentDir, "auth-profiles.json");
    const before = fs.readFileSync(file, "utf8");
    // The computer isn't connected in this test, and that alone refuses neither the start nor the answer.
    expect(await startRefusal()).toBeUndefined();
    expect(await ask()).toEqual({ harness: "antigravity", eligible: true, code: OWN_SIGN_IN_CODE.checked });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it.each([
    ["nothing is stored about it", "no record of one there yet", () => writeStore(undefined)],
    [
      "it needs verifying",
      "it needs verifying. A new chat tries it, and Accounts & Pools shows the sign-in.",
      () => writeStore(signIn({ status: "needs-verifying" })),
    ],
  ])("can't tell, and refuses nothing, when %s", async (_name, words, arrange) => {
    arrange();
    expect(await startRefusal()).toBeUndefined();
    const row = await ask();
    expect(row.eligible).toBe(true);
    expect(row.code).toBeUndefined();
    expect(row.warning).toContain("Arc can't tell whether the sign-in on studio-box works");
    expect(row.warning).toContain(words);
  });

  it("can't tell after a restore, without probing the computer or settling the drift it was restored with", async () => {
    writeStore(drift({ identityRecheckDue: "1" }));
    const row = await ask();
    expect(row.eligible).toBe(true);
    expect(row.code).toBeUndefined();
    expect(row.warning).toContain("it was restored from a backup or signed in again, and the next start checks it");
    expect(JSON.stringify(row)).not.toContain(SEEN);
  });

  it("can't tell when the account can't be read", async () => {
    const answer = await withOwnSignInCheck(
      { harnesses: [{ harness: "antigravity", eligible: true }] },
      { agentId: AGENT, forOperator: true },
      {
        readFacts: async () => {
          throw new Error("store shut");
        },
      },
    );
    expect(answer.harnesses[0]).toMatchObject({ eligible: true });
    expect(answer.harnesses[0].code).toBeUndefined();
    expect(answer.harnesses[0].warning).toContain("its account couldn't be read");
  });

  it("judges the quota by the agent's own model, and only warns when a model is named", async () => {
    writeStore(signIn());
    cacheLowGemini();
    const named = await ask({ entry: "antigravity/gemini-4-neon" });
    expect(named.eligible).toBe(true);
    expect(named.code).toBeUndefined();
    expect(named.warning).toContain("Gemini 5-hour quota on studio-box has 2% left");

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT, "antigravity"),
      machine: MACHINE,
      reach: "computer",
      model: "antigravity/claude-opus-5-5",
    });
    expect(await ask()).toMatchObject({ eligible: true, code: OWN_SIGN_IN_CODE.checked });
  });

  it("gives an agent asking through its tools no reason, account or computer", async () => {
    writeStore(signIn({ status: "expired", email: EXPECTED }));
    const session = "agent:main:aa:owner-chat";
    holdRunTurnOrigin("run-1", { origin: "operator", passedOn: false }, session, undefined, { senderIsOwner: true });
    const toAgent = await ask({ requestedFrom: session, requestedRunId: "run-1" }, agentTool);
    expect(toAgent).toEqual({ harness: "antigravity", eligible: true });
    expect((await ask()).reason).toBe(
      "The Google sign-in on studio-box has expired. On Accounts & Pools, press Sign in again beside it.",
    );
  });

  it("answers a sandboxed agent, whose turn is never the owner's, nothing at all", async () => {
    writeStore(signIn({ status: "expired", email: EXPECTED }));
    const session = "agent:boxed:aa:visitor-chat";
    holdRunTurnOrigin("run-2", { origin: "contact", passedOn: false }, session, undefined, { senderIsOwner: false });
    const res = await call({ requestedFrom: session, requestedRunId: "run-2" }, agentTool);
    expect(res.ok).toBe(false);
    for (const secret of [PROFILE, EXPECTED, MACHINE]) {
      expect(JSON.stringify(res)).not.toContain(secret);
    }
  });

  it("names the addresses of a changed account only to the owner's own connection", async () => {
    writeStore(drift());
    const toReader = await ask({}, readOnlyOperator);
    expect(toReader).toMatchObject({ eligible: false, code: OWN_SIGN_IN_CODE.refused });
    expect(toReader.reason).toBe("The account signed in there changed. The operator must confirm it.");
    expect((await ask()).reason).toContain(SEEN);
  });
});

describe("where a new chat starts when nobody picks a harness for it", () => {
  const CODEX = "openai-codex:plan";
  const CLAUDE = "anthropic:sub";
  const plan = (provider: string) => ({
    type: "oauth",
    provider,
    access: "tok",
    refresh: "ref",
    expires: Date.now() + HOUR,
  });

  /** The agent's own sign-in has expired, and a rule for it names `entry`, paid from a pool of its own. */
  function ruleTo(entry: string, accountOrder: string[], when = { provider: "agent", value: AGENT }) {
    writeStore(undefined, {
      profiles: {
        [PROFILE]: signIn({ status: "expired" }),
        [CODEX]: plan("openai-codex"),
        [CLAUDE]: plan("anthropic"),
      },
      accountPlace: { [CODEX]: "routable", [CLAUDE]: "routable" },
    });
    writeAccountPool({
      id: "mixed-pool",
      name: "Mixed Pool",
      isDefault: false,
      accountOrder,
      strategy: { kind: "inherit" },
      allowedHarnesses: ["antigravity", "codex", "arc"],
    });
    writeAgentPool(AGENT, "mixed-pool");
    writeRoutingTable({ rules: [{ id: "r", when: [when], use: { models: [entry] } }] });
  }

  /** The harness a person's first message really opens the chat on, or the refusal. */
  async function firstMessage(): Promise<{ on?: string; refused?: string }> {
    let on: string | undefined;
    const opened = await openHarnessAgentChat(
      {
        cfg: {} as PlayerOneConfig,
        sessionKey: `agent:${AGENT}:acp:55555555-5555-4555-8555-555555555555`,
        readEntry: () => undefined,
        byPerson: true,
      },
      {
        initialize: async ({ agent }) => {
          on = agent;
        },
        stampOperatorOrigin: async () => {},
      },
    );
    return opened.kind === "refused" ? { refused: opened.message } : { on };
  }

  const answerTo = async (params: Record<string, unknown> = {}, client: Client = owner) =>
    (await call(params, client)).payload as { harnesses: Row[]; start?: unknown };

  it("says the harness a rule sends it to, though the agent's own sign-in has expired", async () => {
    ruleTo("openai-codex/gpt-5.4[harness=codex]", [CODEX]);
    expect(await firstMessage()).toEqual({ on: "codex" });
    const answer = await answerTo();
    expect(answer.start).toEqual({ harness: "codex" });
    // Antigravity itself, picked by hand, is still refused.
    expect(answer.harnesses.find((row) => row.harness === "antigravity")).toMatchObject({
      eligible: false,
      code: OWN_SIGN_IN_CODE.refused,
    });
  });

  it("says Arc when a rule sends it there, which the agent's usual chat key refuses", async () => {
    ruleTo("anthropic/claude-opus-4-6[harness=arc]", [CLAUDE]);
    expect((await firstMessage()).refused).toContain("routed to run natively on Arc");
    expect((await answerTo()).start).toEqual({ harness: "arc" });
  });

  it("gives the start's own refusal when the rule leaves it nowhere to go", async () => {
    ruleTo("openai-codex/gpt-5.4[harness=codex]", []);
    const { refused } = await firstMessage();
    expect(refused).toMatch(/^No usable account .* Nothing was started\.$/u);
    // Asked, not started: the same without the start's own ending.
    expect((await answerTo()).start).toEqual({ refused: refused?.replace(" Nothing was started.", "") });
  });

  it("gives that refusal beside another one of the agent's own harness, and not twice when it is the same", async () => {
    ruleTo("openai-codex/gpt-5.4[harness=codex]", []);
    const { refused } = await firstMessage();
    const startBeside = async (code: string) => {
      const own = { harness: "antigravity" as const, eligible: false, code, reason: "The pool's own words." };
      return (
        await withPlainStart({ harnesses: [own] }, { cfg: {} as PlayerOneConfig, agentId: AGENT, forOperator: true })
      ).start;
    };
    expect(await startBeside("pool_sign_in_resting")).toEqual({
      refused: refused?.replace(" Nothing was started.", ""),
    });
    expect(await startBeside("pool_no_usable_account")).toBeUndefined();
  });

  it("doesn't count a rule for the Default Project, which no new chat is filed in", async () => {
    ruleTo("openai-codex/gpt-5.4[harness=codex]", [CODEX], { provider: "project", value: DEFAULT_PROJECT_ID });
    expect(await firstMessage()).toEqual({ on: "antigravity" });
    const answer = await answerTo({ projectId: DEFAULT_PROJECT_ID });
    expect(answer).not.toHaveProperty("start");
    expect(answer.harnesses.find((row) => row.harness === "antigravity")).toMatchObject({
      eligible: false,
      code: OWN_SIGN_IN_CODE.refused,
    });
  });

  it("says nothing of it without such a rule, with a model named, or to an agent's tool", async () => {
    writeStore(signIn({ status: "expired" }));
    expect(await answerTo()).not.toHaveProperty("start");

    ruleTo("openai-codex/gpt-5.4[harness=codex]", [CODEX]);
    expect(await answerTo({ entry: "openai-codex/gpt-5.4" })).not.toHaveProperty("start");
    const session = "agent:main:aa:owner-chat";
    holdRunTurnOrigin("run-3", { origin: "operator", passedOn: false }, session, undefined, { senderIsOwner: true });
    expect(await answerTo({ requestedFrom: session, requestedRunId: "run-3" }, agentTool)).not.toHaveProperty("start");
  });
});
