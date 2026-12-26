import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../../acp/control-plane/harness-turn-origin.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { resolveProxyCallerPolicy } from "./api-key-policy.js";
import { resolveHarnessCaller } from "./caller.js";
import { credentialIdentity } from "./credential-identity.js";
import { readEffectiveHarnessListedAccounts } from "./effective-pool.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { resetTurnPicksForTests } from "./picked-account.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";
import { openHarnessPool } from "./pool.js";
import { readHarnessEndpointModels } from "./served-models.js";
import { forgetStickyAccountsForTests, rememberStickyAccount } from "./sticky.js";

/** What a harness session's start is checked on, and what pays for its requests, are the same accounts. */

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  // Whose family each provider's sign-ins are, as their plugins say, without loading a plugin.
  readProviderFamilyHarnessesWithPlugin: ({ provider }: { provider: string }) =>
    provider === "anthropic" ? ["claude"] : provider === "openai-codex" ? ["codex"] : [],
}));

const MODEL = "openai/gpt-6.2";
const familyHarnessesOf = () => [];
let directory = "";
let previousStateDir: string | undefined;

/** Keys that bill: `on` are on for chat, which is the operator's yes to them in any pool. */
function keys(ids: string[], on: string[]): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(ids.map((id) => [id, { type: "api_key", provider: "openai", key: `sk-${id}` }])), // secret-scan-ok: test fixture
    accountPlace: Object.fromEntries(ids.map((id) => [id, on.includes(id) ? "routable" : "not_routable"])),
  } as AuthProfileStore;
}

function writePool(id: string, accountOrder: string[]): void {
  writeAccountPool({ id, name: id, isDefault: id === "default", strategy: { kind: "inherit" }, accountOrder });
}

/** The chat's row once its harness session has started on Claude Code. */
async function putStarted(sessionKey: string, agentId: string): Promise<void> {
  const target = createSessionTarget({
    sessionKey,
    kind: "harness",
    harness: "claude",
    place: { kind: "gateway" },
    recordedAt: 1,
  });
  if (!target.ok) {
    throw new Error(target.error);
  }
  await SessionStore.upsert(resolveStorePath(undefined, { agentId }), sessionKey, {
    sessionId: "sid-started",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: "run",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
    sessionTarget: target.target,
  });
}

function callerOf(sessionKey: string, agentId: string) {
  const seat: SeatKeyRow = {
    keyId: "ak_seat",
    claimId: "claim",
    resource: "harness:claude",
    sessionKey,
    agentId,
    projectId: "",
    vaultItemId: "",
    createdAt: 1,
    expiresAt: Date.now() + 3_600_000,
  };
  return resolveHarnessCaller(seat.keyId, { seatOf: () => seat, entryOf: (key) => loadSessionEntry(key).entry });
}

const payers = (sessionKey: string, agentId: string, store: AuthProfileStore) =>
  openHarnessPool({
    apiKeyId: "ak_seat",
    provider: "openai",
    caller: callerOf(sessionKey, agentId),
    store: () => store,
    personsOwnChat: true,
  }).walkOptions;

const startCheck = (sessionKey: string, store: AuthProfileStore) =>
  harnessPoolRoutingAccount({ harness: "claude", pinned: MODEL, sessionKey, store, familyHarnessesOf });

beforeEach(() => {
  closeRoutingStore();
  closePlayerOneDb();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "start-check-pays-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
  setSessionsDbPathForTests(path.join(directory, "sessions.db"));
  setRoutingDbPathForTests(path.join(directory, "routing.db"));
  forgetStickyAccountsForTests();
});

afterEach(() => {
  forgetStickyAccountsForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("an ordinary agent's chat on a harness that has a pool of its own", () => {
  const CHAT = "agent:planner:chat:11111111-1111-4111-8111-111111111111";
  const store = keys(["openai:default", "openai:studio"], ["openai:default", "openai:studio"]);
  const servedPins = async () =>
    await readHarnessEndpointModels({
      harness: "claude",
      sessionKey: CHAT,
      store,
      familyHarnessesOf,
      readCandidates: () => ({
        providers: ["openai"],
        models: [{ provider: "openai", id: "gpt-6.2" }],
      }),
      listServed: async () => [{ model: { provider: "openai", id: "gpt-6.2", api: "openai-responses" } }],
    });

  it.each([
    ["Default Pool alone holds", ["openai:default"], [], "routes"],
    ["the harness's own pool alone holds", [], ["openai:studio"], "no-account"],
  ])(
    "is checked on Default Pool, which pays, when %s an account for its model",
    async (_name, inDefault, own, check) => {
      writePool("default", inDefault);
      writePool("studio", own);
      writeHarnessPoolRecord("claude", { accounts: [], poolId: "studio" });
      expect(startCheck(CHAT, store)).toBe(check);
      expect((await servedPins()).main).toBe("gpt-6.2");

      await putStarted(CHAT, "planner");
      expect(payers(CHAT, "planner", store)).toMatchObject({ poolId: "default", listed: inDefault });
      expect(startCheck(CHAT, store)).toBe(check);
      const policy = resolveProxyCallerPolicy({
        apiKeyId: "ak_seat",
        cfg: undefined,
        caller: callerOf(CHAT, "planner"),
      });
      expect(policy.poolId).toBe("default");
    },
  );

  it("says to reset the harness's settings when those are what stops a harness agent's request", async () => {
    const chat = "agent:robin:acp:44444444-4444-4444-8444-444444444444";
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    writeHarnessPoolRecord("claude", { accounts: [], out: "openai:default" as never });
    await putStarted(chat, "robin");
    holdHarnessTurnOrigin({
      sessionKey: chat,
      runId: "run-1",
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
      useContext: { unattended: false, outside: false },
    });
    try {
      expect(
        resolveProxyCallerPolicy({ apiKeyId: "ak_seat", cfg: undefined, caller: callerOf(chat, "robin") }),
      ).toMatchObject({
        unreadable: true,
        inferenceBlockReason:
          "Claude Code's saved settings are damaged. The operator can reset these settings on Admin, Harnesses.",
      });
    } finally {
      resetHarnessTurnOriginsForTests();
    }
  });

  it("leaves a harness agent's chat on the harness's own pool", async () => {
    const chat = "agent:robin:acp:22222222-2222-4222-8222-222222222222";
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    writePool("default", ["openai:default"]);
    writePool("studio", ["openai:studio"]);
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "studio" });
    expect(startCheck(chat, store)).toBe("routes");
    await putStarted(chat, "robin");
    expect(payers(chat, "robin", store)).toMatchObject({ poolId: "studio", listed: ["openai:studio"] });
  });
});

describe("a harness agent's chat on another harness than its own, with no pool bound", () => {
  const CHAT = "agent:robin:acp:33333333-3333-4333-8333-333333333333";

  it.each([
    ["never uses a key that bills on the yes given for the agent's own harness", [], [], "no-account"],
    ["uses one that is on for chat", ["openai:key"], ["openai:key"], "routes"],
  ])("%s", async (_name, on, listed, check) => {
    const store = keys(["openai:key"], on);
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    writeHarnessPoolRecord("codex", {
      accounts: [
        {
          profileId: "openai:key",
          yes: { at: 1, via: "card", phrase: "pay_per_use", fingerprint: credentialIdentity(store, "openai:key") },
        },
      ],
    });
    expect(startCheck(CHAT, store)).toBe(check);
    await putStarted(CHAT, "robin");
    expect(payers(CHAT, "robin", store).listed).toEqual(listed);
  });

  const needsClaudeSignIn = it.skipIf(!isOptionalAddonPresent("anthropic-subscription"));
  needsClaudeSignIn("keeps the sign-ins that join by themselves for the harness it runs on", async () => {
    const signIn = (access: string) => ({
      type: "oauth" as const,
      provider: "anthropic",
      access,
      refresh: "r",
      expires: Date.now() + 3_600_000,
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:stored": signIn("a"), "anthropic:joined": signIn("b") },
      accountPlace: { "anthropic:stored": "routable", "anthropic:joined": "routable" },
    };
    await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
    writePool("default", ["anthropic:stored", "anthropic:joined"]);
    writeHarnessPoolRecord("codex", { accounts: [{ profileId: "anthropic:stored" }], out: ["openai-codex:gone"] });
    const checked = readEffectiveHarnessListedAccounts({
      harness: "claude",
      scope: { agentId: "robin" },
      store,
    }).map((account) => account.profileId);
    expect(checked).toEqual(["anthropic:stored", "anthropic:joined"]);
    await putStarted(CHAT, "robin");
    const paying = openHarnessPool({
      apiKeyId: "ak_seat",
      provider: "anthropic",
      caller: callerOf(CHAT, "robin"),
      store: () => store,
      personsOwnChat: true,
    }).walkOptions.listed;
    expect(paying).toEqual(checked);
  });

  needsClaudeSignIn(
    "gives an Antigravity agent on Claude Code the Claude sign-ins in Default Pool, and no key",
    async () => {
      const signIn = {
        type: "oauth" as const,
        provider: "anthropic",
        access: "a",
        refresh: "r",
        expires: Date.now() + 3_600_000,
      };
      const store: AuthProfileStore = {
        ...keys(["openai:key"], ["openai:key"]),
        accountPlace: { "openai:key": "routable", "anthropic:plan": "routable", "anthropic:elsewhere": "routable" },
      };
      store.profiles["anthropic:plan"] = signIn;
      store.profiles["anthropic:elsewhere"] = { ...signIn, access: "b" };
      await setAgentHarness(defaultAgentHarnessRow("robin", "antigravity"));
      writePool("default", ["anthropic:plan", "openai:key"]);
      writePool("claude-code-pool", ["anthropic:elsewhere"]);
      writeHarnessPoolRecord("claude", { accounts: [], poolId: "claude-code-pool" });
      writeHarnessPoolRecord("antigravity", { accounts: [] });
      const check = (pinned: string) =>
        harnessPoolRoutingAccount({ harness: "claude", pinned, sessionKey: CHAT, store });
      const before = [check("anthropic/claude-opus-5-6"), check(MODEL)];
      expect(before).toEqual(["routes", "no-account"]);
      await putStarted(CHAT, "robin");
      const paying = (provider: string) =>
        openHarnessPool({
          apiKeyId: "ak_seat",
          provider,
          caller: callerOf(CHAT, "robin"),
          store: () => store,
          personsOwnChat: true,
        }).walkOptions.listed;
      expect(paying("anthropic")).toEqual(["anthropic:plan"]);
      expect(paying("openai")).toEqual([]);
    },
  );

  describe("with a list of the harness it runs on", () => {
    const signIn = (access: string) => ({
      type: "oauth" as const,
      provider: "anthropic",
      access,
      refresh: "r",
      expires: Date.now() + 3_600_000,
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "anthropic:stored": signIn("a"), "anthropic:joined": signIn("b") },
      accountPlace: { "anthropic:stored": "routable", "anthropic:joined": "routable" },
    };
    const checked = () =>
      readEffectiveHarnessListedAccounts({ harness: "claude", scope: { agentId: "robin" }, store }).map(
        (account) => account.profileId,
      );
    const paying = () =>
      openHarnessPool({
        apiKeyId: "ak_seat",
        provider: "anthropic",
        caller: callerOf(CHAT, "robin"),
        store: () => store,
        personsOwnChat: true,
      }).walkOptions.listed;
    beforeEach(async () => {
      writePool("default", ["anthropic:stored", "anthropic:joined"]);
      writeHarnessPoolRecord("codex", { accounts: [{ profileId: "anthropic:stored" }], out: ["openai-codex:gone"] });
      await putStarted(CHAT, "robin");
    });

    needsClaudeSignIn.each([
      ["codex", "anthropic:joined", ["anthropic:stored"]],
      ["codex", "anthropic:stored", ["anthropic:joined"]],
      ["antigravity", "anthropic:joined", ["anthropic:stored"]],
    ] as const)(
      "of an agent set up on %s, never uses %s once it was taken out of that list",
      async (own, out, left) => {
        await setAgentHarness(defaultAgentHarnessRow("robin", own));
        writeHarnessPoolRecord("claude", { accounts: [], out: [out] });
        expect(checked()).toEqual(left);
        expect(paying()).toEqual(left);
      },
    );

    it("uses no account while that list can't be read, and says what to reset", async () => {
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      writeHarnessPoolRecord("claude", { accounts: [], out: "anthropic:joined" as never });
      expect(checked).toThrow();
      expect(paying()).toEqual([]);
      expect(await checkHarnessSessionPoolAllowed({ harness: "claude", cfg: {}, sessionKey: CHAT })).toMatchObject({
        ok: false,
        error:
          "Claude Code's saved settings are damaged. The operator can reset these settings on Admin, Harnesses. Nothing was started.",
      });
    });
  });

  describe("already running on an account whose yes is for the agent's own harness", () => {
    const moves: string[] = [];
    let stopListening = () => {};

    beforeEach(() => {
      moves.length = 0;
      stopListening = onAgentEvent((event) => {
        if (event.data.phase === "account_failover") {
          moves.push(
            `${String(event.data.fromProfileId)} > ${String(event.data.toProfileId)}: ${String(event.data.text)}`,
          );
        }
      });
    });

    afterEach(() => {
      stopListening();
      resetHarnessTurnOriginsForTests();
      resetTurnPicksForTests();
    });

    /** The chat's next request, its row on `openai:key`; `ids` are in the agent's own harness's list, each with a yes. */
    async function nextRequest(ids: string[], on: string[], inTurn = true) {
      const store = keys(ids, on);
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      writeHarnessPoolRecord("codex", {
        accounts: ids.map((profileId) => ({
          profileId,
          yes: { at: 1, via: "card", phrase: "pay_per_use", fingerprint: credentialIdentity(store, profileId) },
        })),
      });
      await putStarted(CHAT, "robin");
      if (inTurn) {
        holdHarnessTurnOrigin({
          sessionKey: CHAT,
          runId: "run-1",
          origin: { origin: "operator", passedOn: false },
          personsOwnChat: true,
          useContext: { unattended: false, outside: false },
        });
      }
      const caller = callerOf(CHAT, "robin");
      return openHarnessPool({
        apiKeyId: "ak_seat",
        provider: "openai",
        ...(caller ? { caller: { ...caller, accounts: { openai: "openai:key" } } } : {}),
        store: () => store,
        personsOwnChat: true,
      });
    }

    it("says once in the chat which account pays now, and why", async () => {
      const pool = await nextRequest(["openai:key", "openai:chat"], ["openai:chat"]);
      expect(pool.walkOptions.listed).toEqual(["openai:chat"]);
      expect(pool.leftAccountStop).toContain("The other accounts in this chat's list can't serve now");
      await pool.served("openai:chat");
      await pool.served("openai:chat");
      expect(moves).toHaveLength(1);
      expect(moves[0]).toContain("openai:key > openai:chat: ");
      expect(moves[0]).toContain("is allowed for another coding app only; this chat now runs on");
    });

    it("stops, saying why, when no other account can take over or no turn runs to say it in", async () => {
      await expect(nextRequest(["openai:key"], [])).rejects.toThrow(
        "No other account in this chat's list can take over",
      );
      resetHarnessTurnOriginsForTests();
      await expect(nextRequest(["openai:key", "openai:chat"], ["openai:chat"], false)).rejects.toThrow(
        "Send a message here to go on with another account",
      );
      expect(moves).toEqual([]);
    });

    it("says it for each conversation of the chat, also after a request that failed", async () => {
      const ids = ["openai:key", "openai:c", "openai:d"];
      rememberStickyAccount("ak_seat", "openai", "openai:key");
      const failed = await nextRequest(ids, ["openai:c", "openai:d"]);
      failed.accountRefused("openai:c");
      const open = async (account: string) => {
        const store = keys(ids, ["openai:c", "openai:d"]);
        const caller = callerOf(CHAT, "robin");
        return openHarnessPool({
          apiKeyId: "ak_seat",
          provider: "openai",
          ...(caller ? { caller: { ...caller, accounts: { openai: account } } } : {}),
          store: () => store,
          personsOwnChat: true,
        });
      };
      // Another conversation was served meanwhile, so the chat's row names its account.
      await (await open("openai:c")).served("openai:d");
      await (await open("openai:d")).served("openai:d");
      expect(moves).toHaveLength(1);
      expect(moves[0]).toContain("openai:key > openai:d: ");
    });

    it("says it to each of two conversations that were on it, whichever account serves them", async () => {
      const ids = ["openai:key", "openai:c", "openai:d"];
      const [first, second] = ["conversation-a", "conversation-b"];
      rememberStickyAccount("ak_seat", "openai", "openai:key", first);
      rememberStickyAccount("ak_seat", "openai", "openai:key", second);
      const store = keys(ids, ["openai:c", "openai:d"]);
      await nextRequest(ids, ["openai:c", "openai:d"]);
      const open = (conversation: string, account: string) => {
        const caller = callerOf(CHAT, "robin");
        return openHarnessPool({
          apiKeyId: "ak_seat",
          provider: "openai",
          ...(caller ? { caller: { ...caller, accounts: { openai: account } } } : {}),
          request: { headers: { "x-claude-code-session-id": conversation }, body: {} },
          store: () => store,
          personsOwnChat: true,
        });
      };
      await open(first, "openai:key").served("openai:c");
      // The first was served, so the chat's row names its account when the second one's request comes.
      await open(second, "openai:c").served("openai:d");
      await open(second, "openai:d").served("openai:d");
      expect(moves).toHaveLength(2);
      expect(moves[0]).toContain("openai:key > openai:c: ");
      expect(moves[1]).toContain("openai:key > openai:d: ");
    });

    it("goes by the account its routing entry names, whatever its row was on, and stops when that is this one", async () => {
      const onEntry = (profileId: string) =>
        holdHarnessSessionKey({
          keyId: "ak_seat",
          sessionKey: CHAT,
          harness: "claude",
          access: {
            token: "t", // secret-scan-ok: a test fixture
            endpoints: {},
            models: {
              main: "gpt-6.2",
              provider: "openai",
              served: [],
              entryAccounts: [{ model: MODEL, profileId }],
              personNamedAccounts: [profileId],
            },
          },
        });
      const ids = ["openai:key", "openai:chat"];
      try {
        onEntry("openai:chat");
        // Not even with no turn to say it in: the row's account is not the chat's any more.
        const named = await nextRequest(ids, ["openai:chat"], false);
        expect(named.walkOptions).toMatchObject({ listed: ["openai:chat"], holdTo: "openai:chat" });
        expect(named.leftAccountStop).toBeUndefined();
        onEntry("openai:key");
        const refused = await nextRequest(ids, ["openai:chat"]);
        expect(refused.walkOptions.holdTo).toBe("openai:key");
        expect(refused.entryUsable?.()).toBe(false);
        expect(moves).toEqual([]);
      } finally {
        resetHarnessSessionKeysForTests();
      }
    });

    it("stays on it, saying nothing, when it is on for chat", async () => {
      const pool = await nextRequest(["openai:key", "openai:chat"], ["openai:key", "openai:chat"]);
      expect(pool.walkOptions.preferredProfile).toBe("openai:key");
      await pool.served("openai:key");
      expect(moves).toEqual([]);
    });
  });
});
