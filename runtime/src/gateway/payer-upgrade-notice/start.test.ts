/** The one look per install, over real stores: who is told, what the entry says, and when it stays silent. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AccountKindPlaces, ApiKeyCredential, AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { type AccountPool, writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { INHERITED_POOL_MARK_SINCE_META_KEY } from "../../player-one-db/schema.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import { checkPayersOnce } from "./start.js";

const EARLIER = "2026-12-01T10:00:00.000Z";
const SINCE = "2026-12-22T07:00:00.000Z";
const LATER = "2026-12-22T09:00:00.000Z";
const RELEASED = "2026-12-28T10:00:00.000Z";
const NOVA_CHAT = "agent:nova:aa:invoices";
const HARNESS_META = {
  backend: "acp",
  agent: "codex",
  runtimeSessionName: "s1",
  mode: "persistent" as const,
  state: "idle" as const,
  lastActivityAt: 1,
};
const cfg = { agents: { list: [{ id: "nova" }, { id: "rex" }] } } as unknown as PlayerOneConfig;

describe("checkPayersOnce", () => {
  let root = "";
  const raise = vi.fn(async (_entry: { question: string; context: string }, _dedupeKey: string) => {});
  const check = async () => await checkPayersOnce({ cfg, raise });
  const text = () => raise.mock.calls[0]?.[0].context ?? "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "payer-upgrade-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", path.join(root, "agent"));
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    flushRouterCaches();
    for (const [id, name] of [
      ["client-a", "Client A"],
      ["personal", "Personal"],
    ]) {
      writeAccountPool({ id, name, isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
    }
    raise.mockReset();
  });

  afterEach(() => {
    closeSessionsDb();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeRoutingStore();
    closePlayerOneDb();
    setSessionsDbPathForTests(null);
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function updatedFromOlderBuild(): void {
    getPlayerOneDb()
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run(INHERITED_POOL_MARK_SINCE_META_KEY, SINCE);
  }

  function firstLookedAt(at: string): void {
    getPlayerOneDb()
      .prepare("INSERT OR REPLACE INTO player_one_meta (key, value) VALUES (?, ?)")
      .run("payer_upgrade_first_look", at);
  }

  function project(name: string, pools: { allowedPools?: string[]; defaultPoolId?: string }, editedAt = EARLIER) {
    const { id } = createProject({ name, ...pools });
    getPlayerOneDb().prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(editedAt, id);
    return id;
  }

  async function addChat(
    sessionKey: string,
    projectId: string,
    over: { entry?: Partial<SessionEntry>; createdAt?: string; depth?: number } = {},
  ): Promise<string> {
    const agentId = sessionKey.split(":")[1];
    const storePath = resolveStorePath(undefined, { agentId });
    await SessionStore.upsert(storePath, sessionKey, { sessionId: sessionKey, updatedAt: 1, ...over.entry });
    const db = getPlayerOneDb();
    db.prepare("DELETE FROM session_index WHERE sessionKey = ?").run(sessionKey);
    const at = over.createdAt ?? EARLIER;
    db.prepare(
      "INSERT INTO session_index (sessionKey, agentId, depth, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
    ).run(sessionKey, agentId, over.depth ?? 0, at, at);
    setSessionProjectId(sessionKey, projectId);
    db.prepare("UPDATE session_projects SET updated_at = ? WHERE session_key = ?").run(EARLIER, sessionKey);
    return storePath;
  }

  async function novaPaysFromClientA(editedAt?: string): Promise<string> {
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    return await addChat(NOVA_CHAT, project("Website", { allowedPools: ["client-a"] }, editedAt));
  }

  it("names the agent, the project, who pays now and before, and how to change it, once", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays");
    expect(text()).toContain(
      "Agent **nova** in project **Website**: since the update on 22 Dec 2026, chats with no pool of their own " +
        "pay from **Client A**. Before, they paid from nova's own pool, **Personal**.",
    );
    expect(text()).toContain("Under Allowed pools tick **Personal** and **Client A**");
  });

  it("says they may have paid where the project was edited since", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA(LATER);
    await check();
    expect(text()).toContain("they may have paid from nova's own pool, **Personal**");
  });

  it("puts new helper chats and moved chats in one entry", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    const entry = { spawnedBy: NOVA_CHAT, poolId: "personal", poolAssignedBy: "inherited" as const };
    await addChat("agent:rex:subagent:old-helper", project("Studio", {}), { entry, depth: 1 });
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("in project **Website**");
    expect(text()).toContain("New helper chats that **nova** starts in project **Studio**");
    expect(text()).toContain("Leave **Helpers inherit this pool** on");
  });

  it("reads past the first page of chats", async () => {
    updatedFromOlderBuild();
    const elsewhere = project("Studio", {});
    for (let index = 100; index < 200; index += 1) {
      await addChat(`agent:nova:aa:a${index}`, elsewhere);
    }
    await novaPaysFromClientA();
    await check();
    expect(text()).toContain("in project **Website**");
  });

  it("changes nothing on the chat it read", async () => {
    updatedFromOlderBuild();
    const storePath = await novaPaysFromClientA();
    const before = SessionStore.getStrict(storePath, NOVA_CHAT);
    await check();
    expect(SessionStore.getStrict(storePath, NOVA_CHAT)).toEqual(before);
  });

  it("stays silent on a new install, also after a later start", async () => {
    await check();
    await novaPaysFromClientA();
    updatedFromOlderBuild();
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  it("stays silent on settings made after an update that changed nothing", async () => {
    updatedFromOlderBuild();
    await check();
    await novaPaysFromClientA();
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  it("leaves out chats made after the update", async () => {
    updatedFromOlderBuild();
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat(NOVA_CHAT, project("Website", { allowedPools: ["client-a"] }), { createdAt: LATER });
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  it("looks again at the next start when the pools can't be read", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    closeRoutingStore();
    setRoutingDbPathForTests(root);
    await expect(check()).rejects.toThrow("can't be read");
    expect(raise).not.toHaveBeenCalled();
    closeRoutingStore();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it("looks again at the next start when the chats' database can't be opened", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    setSessionsDbPathForTests(root);
    await expect(check()).rejects.toThrow("chats can't be read");
    expect(raise).not.toHaveBeenCalled();
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Agent **nova** in project **Website**");
    expect(text()).not.toContain("Couldn't check");
  });

  it("raises the entry again at the next start when it couldn't be raised", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    raise.mockRejectedValueOnce(new Error("inbox unavailable"));
    await expect(check()).rejects.toThrow("inbox unavailable");
    await check();
    expect(raise).toHaveBeenCalledTimes(2);
  });

  /** A default that names one of two accounts of a pool: from its next limit on, the other one answers first. */
  function defaultNamesAnAccount(): void {
    const account = (key: string) => ({ type: "api_key" as const, provider: "fx-plan", key });
    const profiles = { "fx-plan:one": account("k1"), "fx-plan:two": account("k2") };
    saveAuthProfileStore({ version: 1, profiles }, path.join(root, "agent"));
    clearRuntimeAuthProfileStoreSnapshots();
    const accountOrder = ["fx-plan:one", "fx-plan:two"];
    const strategy = { kind: "inherit" as const };
    writeAccountPool({ id: "client-a", name: "Client A", isDefault: false, accountOrder, strategy });
    writeRoutingTable({ default: { models: ["fx-plan/alpha@fx-plan:one"] } });
    flushRouterCaches();
  }

  function toldBefore(...parts: string[]): void {
    const mark = getPlayerOneDb().prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)");
    parts.forEach((part) => mark.run(`payer_upgrade_checked:${part}`, EARLIER));
  }

  it("tells an install that had its entry before that a chat stays where it moved, once and under a key of its own", async () => {
    toldBefore("pools", "other-project-helpers", "accounts");
    defaultNamesAnAccount();
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    // The phone line's part ships in the same release, after it: looked at with it, and silent without a line.
    expect(raise.mock.calls[0]?.[1]).toBe("payer_upgrade_checked:chat-stays+payer_upgrade_checked:phone-line");
    expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays when an account can't answer");
    expect(text()).toContain(
      "the chat then stays on that account while it can answer and has room, so that account pays.",
    );
    expect(text()).not.toContain("No other account pays because of this.");
  });

  it("gives the step for an account that steps in once, and a title for who pays", async () => {
    defaultNamesAnAccount();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays when an account can't answer");
    expect(text()).toContain("**When an account reaches its limit**");
    expect(text().split("To keep an account from stepping in")).toHaveLength(2);
  });

  it("doesn't say who pays changed where another account pays only from a limit on", async () => {
    toldBefore("chat-stays");
    defaultNamesAnAccount();
    await check();
    expect(raise.mock.calls[0]?.[0].question).toBe("An update changed what happens at an account's limit");
    expect(text()).toContain("left your account pools and the order of the accounts in them as they were.");
  });

  it("stays silent on a pool filled in order with an account behind a router, and records the look", async () => {
    const via = { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "one", label: "R" };
    const routed = {
      type: "api_key" as const,
      provider: "fx-plan",
      key: "k1",
      accountKind: "subscription" as const,
      servedKinds: ["chat" as const],
      servedModels: ["alpha"],
      via,
    };
    const direct = { type: "api_key" as const, provider: "fx-plan", key: "k2" };
    const profiles = { "fx-plan:one": routed, "fx-plan:two": direct };
    saveAuthProfileStore({ version: 1, profiles }, path.join(root, "agent"));
    clearRuntimeAuthProfileStoreSnapshots();
    const accountOrder = ["fx-plan:one", "fx-plan:two"];
    const strategy = { kind: "inherit" as const };
    writeAccountPool({ id: "client-a", name: "Client A", isDefault: false, accountOrder, strategy, placement: "fill" });
    writeRoutingTable({ default: { models: ["fx-plan/alpha"] } });
    flushRouterCaches();
    toldBefore("chat-stays");
    await check();
    expect(raise).not.toHaveBeenCalled();
    const looked = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get("payer_upgrade_checked:accounts");
    expect(looked).toBeDefined();
  });

  it("tells pools and accounts in one entry, pools first", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    defaultNamesAnAccount();
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text().indexOf("**Another pool pays**")).toBe(0);
    expect(text()).toContain("**When an account reaches its limit**");
    expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays");
    expect(text().split("**The changes above left")).toHaveLength(2);
  });

  /** A default whose first entry is for a coding harness, which Arc leaves out. */
  function defaultLeadsWithHarnessEntry(): void {
    defaultNamesAnAccount();
    const models = ["fx-plan/alpha@fx-plan:one[harness=claude]", "fx-plan/alpha@fx-plan:two"];
    writeRoutingTable({ default: { models } });
    flushRouterCaches();
  }

  it("gives each part the day of the update that brought its change", async () => {
    updatedFromOlderBuild();
    firstLookedAt(RELEASED);
    await novaPaysFromClientA();
    defaultLeadsWithHarnessEntry();
    await check();
    expect(text()).toContain("since the update on 22 Dec 2026, chats with no pool of their own");
    expect(text()).toContain(
      "Since the update on 28 Dec 2026, chats and jobs that follow the list on Arc leave it out",
    );
  });

  it("keeps the day of the first look when that look failed", async () => {
    defaultLeadsWithHarnessEntry();
    raise.mockRejectedValueOnce(new Error("inbox"));
    await expect(check()).rejects.toThrow("inbox");
    const kept = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get("payer_upgrade_first_look") as { value: string };
    expect(Date.parse(kept.value)).toBeGreaterThan(Date.now() - 60_000);
    firstLookedAt(RELEASED);
    await check();
    expect(raise.mock.calls[1]?.[0].context).toContain("Since the update on 28 Dec 2026, chats and jobs");
  });

  it("tells an install that had the pools' entry about its accounts, once and under a key of its own", async () => {
    updatedFromOlderBuild();
    getPlayerOneDb()
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run("payer_upgrade_checked:pools", LATER);
    await novaPaysFromClientA();
    defaultNamesAnAccount();
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("**Another pool pays**");
    expect(raise.mock.calls[0]?.[1]).toBe(
      "payer_upgrade_checked:other-project-helpers+payer_upgrade_checked:accounts+payer_upgrade_checked:chat-stays+payer_upgrade_checked:phone-line",
    );
  });

  it("tells who pays for helpers started from another project by a chat with a picked pool", async () => {
    firstLookedAt(RELEASED);
    const picked = { poolId: "personal", poolAssignedBy: "operator" as const };
    await addChat(NOVA_CHAT, project("Website", {}), { entry: picked });
    const inherited = {
      poolId: "personal",
      poolAssignedBy: "inherited" as const,
      poolInheritedFromOperator: true as const,
    };
    const studio = project("Studio", { defaultPoolId: "client-a" });
    const entry = { spawnedBy: NOVA_CHAT, ...inherited };
    await addChat("agent:rex:subagent:helper", studio, { entry, depth: 1 });
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain(
      "New helper chats of **rex** in project **Studio**, started from another project by a chat that has **Personal** by your choice",
    );
    expect(text()).toContain(
      "since the update on 28 Dec 2026, they pay from **Client A**. Before, they paid from **Personal**.",
    );
    expect(text()).toContain("For one helper chat that isn't a coding-harness chat: open its Account pool");
    expect(text()).toContain("Set Default pool to **Personal**, then choose **Save pool settings**.");
  });

  it("tells it for the starter's agent's own pool too, on an install that had the pools' entry", async () => {
    firstLookedAt(RELEASED);
    getPlayerOneDb()
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run("payer_upgrade_checked:pools", EARLIER);
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat(NOVA_CHAT, project("Website", {}));
    const entry = { spawnedBy: NOVA_CHAT, poolId: "personal", poolAssignedBy: "inherited" as const };
    const studio = project("Studio", { allowedPools: ["client-a", "personal"] });
    await addChat("agent:rex:subagent:helper", studio, { entry, depth: 1 });
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain(
      "by a chat of **nova** that passes on nova's own pool: since the update on 28 Dec 2026, they pay from **Client A**",
    );
  });

  it("names Default Pool for an ordinary agent's helper on a coding harness bound to another pool", async () => {
    writeHarnessPoolRecord("codex", { accounts: [], poolId: "client-a" });
    const picked = { poolId: "personal", poolAssignedBy: "operator" as const };
    await addChat(NOVA_CHAT, project("Website", {}), { entry: picked });
    const entry = {
      spawnedBy: NOVA_CHAT,
      poolId: "personal",
      poolAssignedBy: "inherited" as const,
      poolInheritedFromOperator: true as const,
      acp: HARNESS_META,
    };
    await addChat("agent:rex:acp:codex-1", project("Studio", {}), { entry, depth: 1 });
    await check();
    expect(text()).toContain("New coding-harness helper chats of **rex** in project **Studio**");
    expect(text()).toContain("they pay from **Default Pool**. Before, they paid from **Personal**.");
  });

  it("says nothing about a helper whose starter was deleted", async () => {
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    const entry = { spawnedBy: NOVA_CHAT, poolId: "personal", poolAssignedBy: "inherited" as const };
    const studio = project("Studio", { allowedPools: ["client-a", "personal"] });
    await addChat("agent:rex:subagent:helper", studio, { entry, depth: 1 });
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  it("says nothing about a helper in its starter's own project", async () => {
    const website = project("Website", {});
    await addChat(NOVA_CHAT, website, { entry: { poolId: "personal", poolAssignedBy: "operator" } });
    const inherited = {
      poolId: "personal",
      poolAssignedBy: "inherited" as const,
      poolInheritedFromOperator: true as const,
    };
    const entry = { spawnedBy: NOVA_CHAT, ...inherited };
    await addChat("agent:rex:subagent:helper", website, { entry, depth: 1 });
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  it("stays silent about routing set up after the first look", async () => {
    await check();
    defaultNamesAnAccount();
    await check();
    expect(raise).not.toHaveBeenCalled();
  });

  describe("the voice-call plugin's phone line", () => {
    const line = (over: Record<string, unknown> = {}, enabled = true) =>
      ({
        agents: { list: [{ id: "main", default: true }, { id: "nova" }, { id: "rex" }] },
        plugins: {
          entries: {
            "voice-call": {
              enabled,
              config: {
                provider: "twilio",
                fromNumber: "+15550000000",
                inboundPolicy: "open",
                streaming: { enabled: true },
                ...over,
              },
            },
          },
        },
      }) as unknown as PlayerOneConfig;
    const checkLine = async (over?: Record<string, unknown>, enabled?: boolean) =>
      await checkPayersOnce({ cfg: line(over, enabled), raise });

    it("says once that calls pay from Default Project's pool, who paid before, and both ways to change it", async () => {
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a" });
      await checkLine();
      await checkLine();
      expect(raise).toHaveBeenCalledTimes(1);
      expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays");
      expect(text()).toContain("Phone line **+15550000000**, calls from people whose chat is in project **");
      expect(text()).toContain("new callers included, and conversations it dials: since the update on ");
      expect(text()).toContain("pay from **Client A**. Before, they paid from **Default Pool**.");
      expect(text()).toContain("as `responsePoolId` in the voice-call plugin's config (`default` is **Default Pool**)");
      expect(text()).not.toContain("helper chats");
      expect(text()).toContain("choose **Default Pool** itself in the list");
    });

    it("tells an install that had the entry's other parts", async () => {
      await check();
      getPlayerOneDb().prepare("DELETE FROM player_one_meta WHERE key = ?").run("payer_upgrade_checked:phone-line");
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a" });
      await checkLine();
      expect(raise.mock.calls.map(([, key]) => key)).toEqual(["payer_upgrade_checked:phone-line"]);
    });

    it("names the project a caller's chat was moved to, by the key the call runs under", async () => {
      setSessionProjectId("voice:15550001111", project("Website", { allowedPools: ["personal"] }));
      setSessionProjectId("agent:main:voice:15550002222", project("Studio", { defaultPoolId: "client-a" }));
      setSessionProjectId("voice:call:call-1", project("Once", { defaultPoolId: "client-a" }));
      await checkLine();
      expect(text()).toContain("calls from people whose chat is in project **Website**: since the update on ");
      expect(text()).toContain("pay from **Personal**");
      expect(text()).not.toContain("**Client A**");
      expect(text()).not.toContain("conversations it dials");
    });

    it("counts the chat of the line's own number as its dialled conversations, not as a caller", async () => {
      setSessionProjectId("voice:15550000000", project("Website", { defaultPoolId: "client-a" }));
      await checkLine();
      expect(text()).toContain("conversations it dials (their chat is in project **Website**)");
      expect(text()).not.toContain("calls from people");
    });

    const callerChat = async (key: string, entry: Partial<SessionEntry>) =>
      await SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), key, {
        sessionId: key,
        updatedAt: 1,
        ...entry,
      });

    it("says it when only helpers change, from main's own pool to the project's Default Pool", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "default", allowedPools: ["default", "personal"] });
      await checkLine();
      expect(raise).toHaveBeenCalledTimes(1);
      expect(text()).toContain(
        "helper chats started during a call from a chat that passes on no pool of its own, and the turns their reports start in a chat with no pool of its own, " +
          "pay from **Default Pool**. Before, they paid from Ready's own pool, **Personal**.",
      );
      expect(text()).not.toContain("replies, listening and speech");
      expect(text()).not.toContain("Save pool settings");
    });

    it("says it for helpers of a caller's chat with a picked pool", async () => {
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "default" });
      await callerChat("voice:15550001111", { poolId: "personal", poolAssignedBy: "operator" });
      await checkLine();
      expect(text()).toContain(
        "helper chats started during a call whose chat has **Personal** as its own pool pay from **Default Pool**. " +
          "Before, they paid from **Personal**.",
      );
      expect(text()).not.toContain("the turns their reports start");
    });

    const FULL = "agent:main:voice:15550001111";
    const personalPicked = { poolId: "personal", poolAssignedBy: "operator" as const };

    it.each([
      ["beside a row without a pool under the short key", true],
      ["alone", false],
    ])("reads the pool picked in the chat's settings, stored under its full key %s", async (_how, withShortRow) => {
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "default" });
      await callerChat(FULL, personalPicked);
      if (withShortRow) {
        await callerChat("voice:15550001111", { updatedAt: 2 });
      }
      await checkLine();
      expect(raise).toHaveBeenCalledTimes(1);
      expect(text()).toContain("whose chat has **Personal** as its own pool pay from **Default Pool**.");
    });

    it("takes the project under the short key for a chat stored under its full one", async () => {
      firstLookedAt(RELEASED);
      setSessionProjectId("voice:15550001111", project("Website", { defaultPoolId: "client-a" }));
      setSessionProjectId(FULL, project("Studio", { defaultPoolId: "default" }));
      await callerChat(FULL, personalPicked);
      await checkLine();
      expect(text()).toContain(
        "project **Website**: since the update on 28 Dec 2026, helper chats started during a call whose chat has **Personal**",
      );
      expect(text()).not.toContain("**Studio**");
    });

    it("reads the chat of the line's own number the same way, and says nothing where its helpers' pool stays", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "default", allowedPools: ["default", "personal"] });
      await callerChat("agent:main:voice:15550000000", { poolId: "default", poolAssignedBy: "operator" });
      await callerChat("voice:15550000000", {});
      await checkLine({ inboundPolicy: "disabled" });
      expect(raise).not.toHaveBeenCalled();
    });

    it("says it beside the calls' own line where the project's pool is another one", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a", allowedPools: ["client-a", "personal"] });
      await checkLine();
      expect(text()).toContain("replies, listening and speech pay from **Client A**. Before, they paid from **Default");
      expect(text()).toContain("pay from **Client A**. Before, they paid from Ready's own pool, **Personal**.");
    });

    it("says it for a helper agent's own pool where the project's default pool isn't among those it allows", async () => {
      writeAgentPool("rex", "personal", Date.parse(EARLIER));
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a", allowedPools: ["personal"] });
      await checkLine();
      expect(text()).toContain(
        "helper chats of **rex** started during a call from a chat that passes on no pool of its own pay from **Client A**. Before, they paid from rex's own pool, **Personal**.",
      );
    });

    it("says nothing about helpers whose pool stays the same", async () => {
      // The project doesn't allow main's own pool, or the one an agent set on a chat, so neither paid for helpers.
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "default" });
      await callerChat("voice:15550001111", { poolId: "client-a", poolAssignedBy: "agent" });
      await callerChat("voice:15550002222", { poolId: "default", poolAssignedBy: "operator" });
      // One withheld call's chat, and a call from the web page: neither is a caller's chat on this line.
      await callerChat("voice:call:call-1", personalPicked);
      await callerChat("agent:main:voice:call:call-2", personalPicked);
      await callerChat("agent:main:voice:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", personalPicked);
      await checkLine();
      expect(raise).not.toHaveBeenCalled();
    });

    it("names only dialled conversations for a line that takes no calls", async () => {
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a" });
      await checkLine({ inboundPolicy: "disabled" });
      expect(text()).toContain("Phone line **+15550000000**, conversations it dials (their chat is in project **");
      expect(text()).toContain(
        "If that pool can't listen, answer and speak on calls, callers are told to try again later, no conversation is dialled, and you get a notice.",
      );
      expect(text()).not.toContain("calls from people");
    });

    /** "Company key", billed per use and allowed for chat, the only account of `poolId`; `more` are allowed too. */
    function poolWithBillingKey(poolId: string, name: string, more: Record<string, ApiKeyCredential> = {}): void {
      const key = {
        type: "api_key" as const,
        provider: "fx-router",
        key: "k-company",
        metadata: { displayName: "Company key" },
      };
      const yes = { by: "operator" as const, at: 1, via: "page" as const, phrase: "pay_per_use" as const };
      const profiles = { ...more, "fx-router:key": key };
      const ids = Object.keys(profiles);
      saveAuthProfileStore(
        {
          version: 1,
          accountYesSince: 1,
          profiles,
          accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
          accountYes: Object.fromEntries(ids.map((id) => [id, { chat: yes }])),
        },
        path.join(root, "agent"),
      );
      clearRuntimeAuthProfileStoreSnapshots();
      const strategy = { kind: "inherit" as const };
      writeAccountPool({ id: poolId, name, isDefault: false, accountOrder: ["fx-router:key"], strategy });
    }

    it("ends an entry of the phone line alone with the accounts that can add to a bill in the project's pool", async () => {
      firstLookedAt(RELEASED);
      toldBefore("pools", "other-project-helpers", "accounts", "chat-stays");
      poolWithBillingKey("client-a", "Client A");
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a" });
      await checkLine();
      expect(raise).toHaveBeenCalledTimes(1);
      expect(raise.mock.calls[0]?.[1]).toBe("payer_upgrade_checked:phone-line");
      expect(text()).toContain("since the update on 28 Dec 2026, replies, listening and speech pay from **Client A**.");
      expect(text()).toContain("**Can add to a bill:** Company key.");
      expect(text()).not.toContain("No other account pays because of this.");
    });

    it("counts the phone line's pool in the bill line beside another part", async () => {
      firstLookedAt(RELEASED);
      toldBefore("pools", "other-project-helpers", "accounts");
      defaultNamesAnAccount();
      const plan = (key: string) => ({ type: "api_key" as const, provider: "fx-plan", key });
      poolWithBillingKey("personal", "Personal", { "fx-plan:one": plan("k1"), "fx-plan:two": plan("k2") });
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "personal" });
      await checkLine();
      expect(raise).toHaveBeenCalledTimes(1);
      expect(raise.mock.calls[0]?.[1]).toBe("payer_upgrade_checked:chat-stays+payer_upgrade_checked:phone-line");
      expect(text()).toContain("**When a chat's account can't answer**");
      expect(text()).toContain("replies, listening and speech pay from **Personal**.");
      expect(text()).toMatch(/\*\*Can add to a bill:\*\* [^\n]*Company key/);
      expect(text()).not.toContain("No other account pays because of this.");
    });

    it("says that a line's own pool pays for listening, speech and helpers too, and who paid before", async () => {
      firstLookedAt(RELEASED);
      writeAgentPool("rex", "personal", Date.parse(EARLIER));
      await callerChat("voice:15550001111", personalPicked);
      setSessionProjectId("voice:15550002222", project("Website", { defaultPoolId: "personal" }));
      await checkLine({ responsePoolId: "Client-A" });
      expect(raise.mock.calls[0]?.[0].question).toBe("An update changed who pays");
      const since = "since the update on 28 Dec 2026, ";
      const named = `Phone line **+15550000000** names **Client A** as its pool: ${since}listening and speech pay from it too, as replies do. Before, they paid from **Default Pool**.`;
      expect(text().split(named)).toHaveLength(2);
      const followed =
        "helper chats that followed the project, started during a call, and the turns their reports start in a chat with no pool of its own, pay from **Client A**. Before, they paid from ";
      expect(text()).toContain(`${since}${followed}**Default Pool**.`);
      expect(text()).toContain(`project **Website**: ${since}${followed}**Personal**.`);
      expect(text()).toContain(
        "helper chats started during a call whose chat has **Personal** as its own pool pay from",
      );
      expect(text()).toContain("Before, they paid from rex's own pool, **Personal**.");
      expect(text()).not.toContain("replies, listening and speech pay");
      expect(text()).not.toContain("Save pool settings");
    });

    const READY_AND_REPORTS =
      "helper chats of **Ready** started during a call from a chat that passes on no pool of its own, and the turns that helpers' reports start in a chat with no pool of its own, pay from ";
    const WITHOUT_POOL =
      "helper chats of agents with no pool of their own, started during a call from a chat that passes on no pool of its own, pay from ";

    it("tells main's own helpers from those of agents without a pool where the project has no pools", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      await checkLine({ responsePoolId: "client-a" });
      expect(text()).toContain(
        `${READY_AND_REPORTS}**Client A**. Before, they paid from Ready's own pool, **Personal**.`,
      );
      expect(text()).toContain(`${WITHOUT_POOL}**Client A**. Before, they paid from **Default Pool**.`);
      expect(text().split("helper chats")).toHaveLength(3);
    });

    it("tells only of the helpers of agents without a pool where the line names main's own pool", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      await checkLine({ responsePoolId: "personal" });
      expect(text()).toContain(`${WITHOUT_POOL}**Personal**. Before, they paid from **Default Pool**.`);
      expect(text().split("helper chats")).toHaveLength(2);
      expect(text()).not.toContain("reports start");
    });

    it("leaves out the helpers of a caller's chat that has the line's own pool picked, which paid for them before too", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      await callerChat("voice:15550001111", { poolId: "client-a", poolAssignedBy: "operator" });
      await checkLine({ responsePoolId: "client-a" });
      expect(text()).toContain(READY_AND_REPORTS);
      expect(text()).toContain(WITHOUT_POOL);
      // Every line on helpers is only about chats that pass on no pool, and that chat has no line of its own.
      expect(text().split("helper chats")).toHaveLength(3);
      expect(text().split("from a chat that passes on no pool of its own")).toHaveLength(3);
      expect(text()).not.toContain("whose chat has");
    });

    it("names another agent whose own pool is main's too, beside agents without a pool", async () => {
      writeAgentPool("main", "personal", Date.parse(EARLIER));
      writeAgentPool("rex", "personal", Date.parse(EARLIER));
      await checkLine({ responsePoolId: "client-a" });
      expect(text()).toContain(READY_AND_REPORTS);
      expect(text()).toContain(
        "helper chats of **rex** started during a call from a chat that passes on no pool of its own pay from **Client A**. Before, they paid from rex's own pool, **Personal**.",
      );
      expect(text()).toContain(WITHOUT_POOL);
    });

    it("says it for the calls of a line's own pool where a project's pools can't be read", async () => {
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run('"damaged"', DEFAULT_PROJECT_ID);
      await checkLine({ responsePoolId: "client-a" });
      expect(text()).toContain("listening and speech pay from it too");
      expect(text()).toContain("**Couldn't check which pool paid for calls' helpers**");
    });

    it.each([
      ["callers are told to try again later, no conversation is dialled", "open"],
      ["no conversation is dialled", "disabled"],
    ])("says that %s where the line's own pool doesn't exist (calls in: %s)", async (now, inboundPolicy) => {
      firstLookedAt(RELEASED);
      await checkLine({ responsePoolId: "gone", inboundPolicy });
      expect(raise.mock.calls[0]?.[0].question).toBe("An update stopped conversations on a phone line");
      expect(text()).toContain(
        `names \`gone\` as its pool, and there is no such pool. Since the update on 28 Dec 2026, ${now}, and you get a notice. Before, its calls were answered on **Default Pool**.`,
      );
      expect(text()).toContain(
        "the pool of the project its chat is in, or from **Default Pool** if that project has none.",
      );
      expect(text()).toContain("No other account pays because of this.");
    });

    /** OpenAI keys in Client A, which pays for calls; `kindPlaces` is where each stands for its uses but chat. */
    function voiceKeys(
      names: string[],
      kindPlaces: AccountKindPlaces,
      over: { store?: Partial<AuthProfileStore>; pool?: Partial<AccountPool> } = {},
    ): void {
      const ids = names.map((name) => `openai:${name}`);
      const each = <T>(value: (id: string) => T) => Object.fromEntries(ids.map((id) => [id, value(id)]));
      saveAuthProfileStore(
        {
          version: 1,
          accountYesSince: 1,
          profiles: each((id) => ({
            type: "api_key" as const,
            provider: "openai",
            key: `k-${id}`,
            metadata: { displayName: id.slice("openai:".length) },
          })),
          accountPlace: each(() => "not_routable" as const),
          accountKindPlaces: each(() => kindPlaces),
          ...over.store,
        },
        path.join(root, "agent"),
      );
      clearRuntimeAuthProfileStoreSnapshots();
      const strategy = { kind: "inherit" as const };
      writeAccountPool({
        id: "client-a",
        name: "Client A",
        isDefault: false,
        accountOrder: ids,
        strategy,
        ...over.pool,
      });
      updateProject(DEFAULT_PROJECT_ID, { defaultPoolId: "client-a" });
    }

    const LISTENING_OFF: AccountKindPlaces = { places: { "live-voice": "not_routable" } };
    const NONE_BILLS = "None of the accounts Arc uses by itself in these pools is billed per use.";

    it.each([
      ["whose uses are all off", LISTENING_OFF],
      ["whose adding isn't finished", { ...LISTENING_OFF, stepOpenAt: 1 }],
    ])("counts a key %s in the bill line, since listening on calls uses it", async (_which, kindPlaces) => {
      voiceKeys(["Voice key"], kindPlaces);
      await checkLine();
      expect(text()).toContain("**Can add to a bill:** Voice key.");
      expect(text()).not.toContain(NONE_BILLS);
    });

    it("counts the key that listens while the one before it is at its limit, and that one too", async () => {
      const usageStats = { "openai:Voice key": { cooldownUntil: Date.now() + 60_000 } };
      voiceKeys(["Voice key", "Spare key"], LISTENING_OFF, { store: { usageStats } });
      await checkLine();
      expect(text()).toContain("**Can add to a bill:** Voice key, Spare key.");
    });

    it("doesn't count a key that listening can't get", async () => {
      voiceKeys(["Voice key"], LISTENING_OFF, { pool: { disabledKinds: { "live-voice": true } } });
      await checkLine();
      expect(text()).toContain("replies, listening and speech pay from **Client A**.");
      expect(text()).toContain(NONE_BILLS);
    });

    it.each([
      ["its own steps", '["client-a"]', "**The phone line pays from its project's pool**"],
      ["the list of what it couldn't read", '"damaged"', "**Couldn't check the phone line's pool**"],
    ])("keeps the step of the part before it out of the phone line's part, above %s", async (_what, pools, heading) => {
      toldBefore("pools", "other-project-helpers", "accounts");
      defaultNamesAnAccount();
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run(pools, DEFAULT_PROJECT_ID);
      await checkLine();
      const blocks = text().split("\n\n");
      const step = blocks.findIndex((block) => block.startsWith("To keep an account from stepping in"));
      expect(blocks[step - 2]).toBe("**When a chat's account can't answer**");
      expect(blocks[step + 1]).toBe(heading);
      expect(text().split("To keep an account from stepping in")).toHaveLength(2);
    });

    it("says so when the project's pools can't be read", async () => {
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run('"damaged"', DEFAULT_PROJECT_ID);
      await checkLine();
      expect(text()).toContain("**Couldn't check the phone line's pool**");
    });

    it.each([
      ["the project has no pools set", undefined, {}, true],
      ["the project's pool is the Default Pool", "default", {}, true],
      ["the line names the Default Pool, which paid for all of it", undefined, { responsePoolId: "default" }, true],
      ["the plugin is off", "client-a", {}, false],
      ["the plugin's own switch is off", "client-a", { enabled: false }, true],
      ["the line doesn't stream", "client-a", { streaming: { enabled: false } }, true],
      ["the carrier isn't one Arc accounts pay for", "client-a", { provider: "telnyx" }, true],
    ])("stays silent when %s", async (_when, defaultPoolId, over, enabled) => {
      if (defaultPoolId) {
        updateProject(DEFAULT_PROJECT_ID, { defaultPoolId });
      }
      await checkLine(over, enabled);
      expect(raise).not.toHaveBeenCalled();
    });
  });

  function indexOnlyChat(sessionKey: string, projectId: string): void {
    const agentId = sessionKey.split(":")[1];
    const db = getPlayerOneDb();
    db.prepare("DELETE FROM session_index WHERE sessionKey = ?").run(sessionKey);
    db.prepare(
      "INSERT INTO session_index (sessionKey, agentId, depth, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
    ).run(sessionKey, agentId, 0, EARLIER, EARLIER);
    setSessionProjectId(sessionKey, projectId);
    db.prepare("UPDATE session_projects SET updated_at = ? WHERE session_key = ?").run(EARLIER, sessionKey);
  }

  it("omits the single-chat pool step for harness-only changes and gives Allowed pools for carried Default Pool", async () => {
    updatedFromOlderBuild();
    const projectId = project("Website", { defaultPoolId: "client-a" });
    await addChat("agent:nova:acp:codex-1", projectId, {
      entry: { poolId: "default", poolAssignedBy: "inherited", acp: HARNESS_META },
    });
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("coding-harness chats that carry **Default Pool** pay from **Client A**");
    expect(text()).not.toContain("For one chat: open its Account pool");
    expect(text()).not.toContain("choose Inherit first");
    expect(text()).toContain(
      "For nova's coding-harness chats in Website that carry **Default Pool**: open the project **Website**, then **Advanced**. Under Allowed pools tick **Default Pool** and **Client A**, then choose **Save pool settings**. Every agent in the project may then use **Default Pool** without asking, and other chats there that carry it or whose agent has it as its own pool pay from it too.",
    );
  });

  it("gives the Allowed pools step for harness chats that carry another pool", async () => {
    updatedFromOlderBuild();
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat("agent:nova:acp:codex-1", project("Website", { allowedPools: ["client-a"] }), {
      entry: { poolId: "personal", poolAssignedBy: "inherited", acp: HARNESS_META },
    });
    await check();
    expect(text()).toContain("coding-harness chats that carry **Personal** pay from **Client A**");
    expect(text()).toContain("Under Allowed pools tick **Personal** and **Client A**");
    expect(text()).toContain("Every agent in the project may then use **Personal** without asking");
    expect(text()).not.toContain("open its Account pool");
  });

  it("leaves harness chats out of the single-chat step when both kinds are listed", async () => {
    updatedFromOlderBuild();
    const website = project("Website", { defaultPoolId: "client-a" });
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat(NOVA_CHAT, website);
    await addChat("agent:rex:acp:codex-1", website, {
      entry: { poolId: "default", poolAssignedBy: "inherited", acp: HARNESS_META },
    });
    await check();
    expect(text()).toContain("chats with no pool of their own pay from **Client A**");
    expect(text()).toContain("coding-harness chats that carry **Default Pool** pay from **Client A**");
    expect(text()).toContain("For one chat that isn't a coding-harness chat: open its Account pool");
    expect(text()).not.toContain("For one chat: open");
  });

  it("tells to choose Default Pool itself rather than Inherit when a project list has no default", async () => {
    updatedFromOlderBuild();
    await addChat(NOVA_CHAT, project("Website", { allowedPools: ["client-a", "personal"] }));
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("For one chat: open its Account pool");
    expect(text()).toContain(
      "Under Default pool, choose **Default Pool** itself in the list, not **Inherit**, then choose **Save pool settings**.",
    );
  });

  it("leaves Engram sleep sessions out of the entry", async () => {
    updatedFromOlderBuild();
    const withEngram = {
      agents: { list: [{ id: "nova" }, { id: "rex" }, { id: "engram" }] },
    } as unknown as PlayerOneConfig;
    // Engram's chats are always filed in the Default Project.
    updateProject(DEFAULT_PROJECT_ID, { allowedPools: ["client-a"] });
    getPlayerOneDb().prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(EARLIER, DEFAULT_PROJECT_ID);
    writeAgentPool("engram", "personal", Date.parse(EARLIER));
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat("agent:engram:sleep:my-space:q1", DEFAULT_PROJECT_ID);
    await addChat(NOVA_CHAT, DEFAULT_PROJECT_ID);
    await checkPayersOnce({ cfg: withEngram, raise });
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Agent **nova** in project");
    expect(text()).not.toMatch(/engram/i);
  });

  it("skips an unregistered agent's unreadable chat store without naming it", async () => {
    updatedFromOlderBuild();
    const website = project("Website", { allowedPools: ["client-a"] });
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat(NOVA_CHAT, website);
    const brokenPath = resolveStorePath(undefined, { agentId: "removed" });
    fs.mkdirSync(path.dirname(brokenPath), { recursive: true });
    fs.writeFileSync(brokenPath, "{broken");
    indexOnlyChat("agent:removed:aa:old", website);
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Agent **nova** in project **Website**");
    expect(text()).not.toContain("Couldn't check");
    expect(text()).not.toContain("removed");
  });

  it("reports readable changes alongside a registered agent whose chat store can't be read", async () => {
    updatedFromOlderBuild();
    const website = project("Website", { allowedPools: ["client-a"] });
    writeAgentPool("nova", "personal", Date.parse(EARLIER));
    await addChat(NOVA_CHAT, website);
    const brokenPath = resolveStorePath(undefined, { agentId: "rex" });
    fs.mkdirSync(path.dirname(brokenPath), { recursive: true });
    fs.writeFileSync(brokenPath, "{broken");
    indexOnlyChat("agent:rex:aa:broken", website);
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Agent **nova** in project **Website**");
    expect(text()).toContain("Couldn't check:\n\n- Agent **rex**: chat store couldn't be read.");
  });

  it("reports readable changes alongside a project with unreadable pool settings", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    const broken = project("Broken", {});
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run("{broken", broken);
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Agent **nova** in project **Website**");
    expect(text()).toContain("Couldn't check:\n\n- Project **Broken**: pool settings couldn't be read.");
  });

  it("raises a couldn't-check entry when only a project's pool settings are unreadable", async () => {
    updatedFromOlderBuild();
    const broken = project("Broken", {});
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run("{broken", broken);
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0]?.[0].question).toBe("An update couldn't check who pays");
    expect(text()).toBe("**Couldn't check who pays**\n\n- Project **Broken**: pool settings couldn't be read.");
  });
});
