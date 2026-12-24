/** The one look per install, over real stores: who is told, what the entry says, and when it stays silent. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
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

  it("tells pools and accounts in one entry, pools first", async () => {
    updatedFromOlderBuild();
    await novaPaysFromClientA();
    defaultNamesAnAccount();
    await check();
    await check();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(text().indexOf("**Another pool pays**")).toBe(0);
    expect(text()).toContain("**From the next time it happens**");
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
    expect(raise.mock.calls[0]?.[1]).toBe("payer_upgrade_checked:other-project-helpers+payer_upgrade_checked:accounts");
  });

  it("tells who pays for helpers started from another project by a chat with a picked pool", async () => {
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
    expect(text()).toContain("since this update, they pay from **Client A**. Before, they paid from **Personal**.");
    expect(text()).toContain("For one helper chat that isn't a coding-harness chat: open its Account pool");
    expect(text()).toContain("Set Default pool to **Personal**, then choose **Save pool settings**.");
  });

  it("tells it for the starter's agent's own pool too, on an install that had the pools' entry", async () => {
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
      "by a chat of **nova** that passes on nova's own pool: since this update, they pay from **Client A**",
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
