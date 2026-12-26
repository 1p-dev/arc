/** `project.chatProjects.get`: every project an agent's chats are in or can be filed in, on real stores. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, type PlayerOneConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { CronJob } from "../../cron/types.js";
import { createEndpoint, setEndpointEnabled } from "../../infra/webhook-endpoints.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  deleteProject,
  linkEntity,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { putTrashItem } from "../../trash/store.js";
import { CHAT_TRASH_TYPE } from "../../trash/types.js";
import {
  closePhoneLinesStore,
  insertPhoneLine,
  setPhoneLinesDbPathForTests,
} from "../../voice/telephony/line-store.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { projectsHandlers } from "./projects.js";
import type { GatewayClient } from "./types.js";

const IDLE = { endedAt: 1_000, status: "done" };

function clientNamed(
  id: string,
  displayName?: string,
  internal?: Record<string, unknown>,
  scopes: string[] = ["operator.read"],
): GatewayClient {
  return {
    connect: { role: "operator", scopes, client: { id, mode: "webchat", displayName } },
    ...(internal ? { internal } : {}),
  } as unknown as GatewayClient;
}

const OPERATOR_PAGE = clientNamed(GATEWAY_CLIENT_IDS.CONTROL_UI, undefined, undefined, [
  "operator.admin",
  "operator.read",
]);

let listJobs: () => Promise<CronJob[]>;

type Answer = { ok: boolean; projectIds?: string[]; message?: string };

async function ask(agentId: unknown = "coder", client: GatewayClient | null = OPERATOR_PAGE): Promise<Answer> {
  let answer: Answer | undefined;
  await projectsHandlers["project.chatProjects.get"]({
    params: { agentId },
    client,
    // The page's question covers jobs that are switched off, which the service leaves out unless asked.
    context: {
      cron: {
        list: async (opts?: { includeDisabled?: boolean }) =>
          (await listJobs()).filter((job) => job.enabled || opts?.includeDisabled === true),
      },
    },
    respond: (ok: boolean, payload?: { projectIds?: string[] }, error?: { message?: string }) => {
      answer = { ok, projectIds: payload?.projectIds, message: error?.message };
    },
  } as never);
  return answer!;
}

describe("project.chatProjects.get", () => {
  let dir = "";
  let home = "";

  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

  const config = (bindings: unknown[] = [], defaultAgentId = "main", hooks?: unknown) =>
    setRuntimeConfigSnapshot({
      agents: { list: ["main", "coder"].map((id) => ({ id, default: id === defaultAgentId })) },
      bindings,
      hooks,
    } as unknown as PlayerOneConfig);
  const project = (name: string): string => createProject({ name }).id;

  function chat(key: string, projectId?: string, extra: Record<string, unknown> = {}): string {
    const sessionKey = `agent:coder:${key}`;
    dbUpsertEntry(path.join(dir, "agents", "coder", "sessions", "sessions.json"), sessionKey, {
      sessionId: `s-${key}`,
      updatedAt: 1_000,
      ...extra,
    });
    if (projectId) {
      setSessionProjectId(sessionKey, projectId);
    }
    return sessionKey;
  }

  function phoneLine(lineId: string, agentId: string, projectId?: string): void {
    insertPhoneLine({
      lineId,
      agentId,
      provider: "vapi",
      mode: "brain",
      numbers: [],
      operatorNumbers: [],
      apiKeyId: `key-${lineId}`,
      keyPrefix: "ek_example",
      legacyPlaintextSecret: false,
      ...(projectId ? { projectId } : {}),
      createdAt: 1_000,
      updatedAt: 1_000,
    });
  }

  /** A scheduled job, filed in `projectId` when one is given. */
  function job(id: string, projectId?: string, extra: Partial<CronJob> = {}): CronJob {
    if (projectId) {
      linkEntity("scheduled_task", id, projectId);
    }
    return {
      id,
      agentId: "coder",
      name: id,
      enabled: true,
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "Report" },
      ...extra,
    } as CronJob;
  }

  /** A Memory Space linked to `projectIds`, or `owner`'s own space, which goes where its owner goes. */
  function memorySpace(slug: string, projectIds: string[], owner?: string): void {
    getOrchestrationDb()
      .prepare(
        `INSERT INTO memory_systems
           (slug, memory_id, workspace_path, system_root, created_at, updated_at, space_kind, owner_agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        `id-${slug}`,
        dir,
        path.join(dir, slug),
        "2026-01-01",
        "2026-01-01",
        owner ? "agent" : "shared",
        owner ?? null,
      );
    if (projectIds.length > 0) {
      linkEntity("memory", `id-${slug}`, projectIds);
    }
  }

  function putInTrash(sessionKey: string, currentSessionId: string, projectId: string): void {
    const deletedAt = "2026-07-01T12:00:00.000Z";
    putTrashItem({
      entityType: CHAT_TRASH_TYPE,
      entityKey: sessionKey,
      parentKey: null,
      parentRelation: null,
      projectId,
      title: "Old Notes",
      deletedAt,
      snapshot: {
        version: 1,
        capturedAt: deletedAt,
        sessionKey,
        agentId: "coder",
        currentSessionId,
        parent: null,
        generationIds: [currentSessionId],
        generations: [],
        lineageStatus: "complete",
        missing: [],
        probeErrors: [],
        issues: [],
      },
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "agent-chat-projects-"));
    process.env.PLAYER_ONE_STATE_DIR = dir;
    // First: it moves 1p.db beside it, which the next lines put where these tests want it.
    setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setSessionsDbPathForTests(path.join(dir, "sessions.db"));
    setPhoneLinesDbPathForTests(path.join(dir, "phone-lines.db"));
    listJobs = async () => [];
    setSystemAgentIds([]);
    config();
    home = project("Home");
    linkEntity("agent", "coder", home);
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closePhoneLinesStore();
    setPhoneLinesDbPathForTests(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers with the memberships alone for an agent whose chats are all in them", async () => {
    const second = project("Another");
    linkEntity("agent", "coder", second);
    chat("webchat:one", home);
    chat("webchat:two", second);
    expect(await ask()).toEqual({ ok: true, projectIds: [second, home], message: undefined });
  });

  it("answers with the Default Project for an agent in no project", async () => {
    expect((await ask("newcomer")).projectIds).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("adds the project of every stored chat, once: running, idle, a finished helper, and one never filed", async () => {
    const running = project("Running");
    const idle = project("Idle");
    const helped = project("Helped");
    chat("webchat:running", running);
    chat("webchat:idle", idle, IDLE);
    chat("webchat:idle-too", idle, IDLE);
    chat("subagent:helper", helped, { ...IDLE, spawnedBy: "agent:main:webchat:lead" });
    chat("webchat:unfiled");
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, helped, home, idle, running]);
  });

  it("reads an agent named in another case, and leaves out other agents' chats", async () => {
    const visited = project("Visited");
    chat("webchat:one", visited);
    const other = "agent:coder-2:webchat:one";
    dbUpsertEntry(path.join(dir, "agents", "coder-2", "sessions", "sessions.json"), other, {
      sessionId: "s-other",
      updatedAt: 1_000,
    });
    setSessionProjectId(other, project("Elsewhere"));
    expect((await ask("Coder")).projectIds).toEqual([home, visited]);
  });

  it("leaves out a chat in the Trash, but not a new chat under the same key", async () => {
    const binned = project("Binned");
    const reused = project("Reused");
    putInTrash(chat("webchat:binned", binned, IDLE), "s-webchat:binned", binned);
    putInTrash(chat("webchat:reused", reused), "s-an-earlier-one", reused);
    expect((await ask()).projectIds).toEqual([home, reused]);
  });

  it("adds the project each channel binding files chats in, before any chat has arrived", async () => {
    const support = project("Support");
    const sales = project("Sales");
    config([
      { agentId: "coder", projectId: support, match: { channel: "telegram", accountId: "help" } },
      { agentId: "Coder", projectId: sales, match: { channel: "whatsapp" } },
      { agentId: "someone-else", projectId: project("Theirs"), match: { channel: "telegram", accountId: "other" } },
    ]);
    expect((await ask()).projectIds).toEqual([home, sales, support]);
  });

  it.each([
    ["names no project", undefined],
    ["names a project that is gone", "gone"],
  ])("adds the Default Project for a binding that %s", async (_what, named) => {
    let projectId: string | undefined;
    if (named) {
      projectId = project("Gone");
      deleteProject(projectId);
    }
    config([{ agentId: "coder", projectId, match: { channel: "telegram", accountId: "help" } }]);
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
  });

  it("adds the Default Project for a binding whose project name is shared, or whose account is *", async () => {
    // No call gives two projects one name now; an older store can hold them.
    const twins = [project("Twin"), project("Second twin")];
    getPlayerOneDb().prepare("UPDATE projects SET name = 'Twin' WHERE id = ?").run(twins[1]);
    config([{ agentId: "coder", projectId: "Twin", match: { channel: "telegram", accountId: "help" } }]);
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
    const anyAccount = { channel: "telegram", accountId: "*" };
    config([{ agentId: "coder", projectId: project("Support"), match: anyAccount }]);
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
  });

  it("adds the project each phone line files its calls' chats in, before any call", async () => {
    const support = project("Support");
    phoneLine("line-1", "coder", support);
    phoneLine("line-2", "main", project("Theirs"));
    expect((await ask()).projectIds).toEqual([home, support]);
    phoneLine("line-3", "coder");
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home, support]);
  });

  it("adds the project of each scheduled job of the agent, before any run, switched off or not", async () => {
    const nightly = project("Nightly");
    const paused = project("Paused");
    const theirs = project("Theirs");
    const jobs = [
      job("job-1", nightly),
      job("job-2", paused, { enabled: false, agentId: "Coder" }),
      job("job-3", theirs, { agentId: "main" }),
      job("job-4", theirs, { agentId: undefined }),
      job("job-5", theirs, { agentId: "not-set-up" }),
      // It posts into a chat that is already there, so it files none.
      job("job-6", theirs, { payload: { kind: "sessionInput" } as CronJob["payload"] }),
    ];
    listJobs = async () => jobs;
    expect((await ask()).projectIds).toEqual([home, nightly, paused]);
    listJobs = async () => [job("job-7")];
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
  });

  it("counts a job whose payload is missing for its own agent, and for no other", async () => {
    const nightly = project("Nightly");
    const theirs = project("Theirs");
    const jobs = [
      job("job-1", nightly, { payload: undefined }),
      job("job-2", theirs, { payload: undefined, agentId: "main" }),
    ];
    listJobs = async () => jobs;
    expect((await ask()).projectIds).toEqual([home, nightly]);
  });

  it("adds the Default Project for the default agent, which channels with no binding go to", async () => {
    config([], "coder");
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
  });

  it("counts a job that names no agent, or one that isn't set up, for the default agent", async () => {
    config([], "coder");
    const nightly = project("Nightly");
    const weekly = project("Weekly");
    const jobs = [job("job-1", nightly, { agentId: undefined }), job("job-2", weekly, { agentId: "not-set-up" })];
    listJobs = async () => jobs;
    expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home, nightly, weekly]);
  });

  describe("webhooks", () => {
    const configured = (mapping: Record<string, unknown>) =>
      config([], "main", { mappings: [{ agentId: "coder", ...mapping }] });
    const stored = (target: Record<string, unknown>, expiresAt?: number) =>
      createEndpoint({ kind: "agent_turn", source: "agent", target: { agentId: "coder", ...target }, expiresAt });

    it.each([
      ["set in the config", configured],
      ["made by an agent", stored],
    ])("adds the Default Project for one %s that files its chats there", async (_which, hook) => {
      hook({});
      // The agent's only project takes the chats of a hook that names none.
      expect((await ask()).projectIds).toEqual([home]);
      const second = project("Second");
      linkEntity("agent", "coder", second);
      expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home, second]);
    });

    it("counts one that is switched off, since switching it on again asks nothing", async () => {
      const second = project("Second");
      linkEntity("agent", "coder", second);
      setEndpointEnabled(stored({}).id, false, { reason: "operator" });
      expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home, second]);
    });

    it("adds nothing for one that names a project of the agent, and Default for one that names another", async () => {
      linkEntity("agent", "coder", project("Second"));
      const members = (await ask()).projectIds!;
      stored({ projectId: home });
      expect((await ask()).projectIds).toEqual(members);
      stored({ projectId: project("Not a member") });
      expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, ...members]);
    });

    it("adds the Default Project for one that names a chat of its own, which nothing files", async () => {
      configured({ sessionKey: "hook:orders" });
      expect((await ask()).projectIds).toEqual([home]);
      configured({ sessionKey: "orders" });
      expect((await ask()).projectIds).toEqual([DEFAULT_PROJECT_ID, home]);
    });

    it("leaves out another agent's, one that starts no turn, and one that has expired", async () => {
      linkEntity("agent", "coder", project("Second"));
      const members = (await ask()).projectIds;
      configured({ action: "notify" });
      stored({ agentId: "main" });
      stored({}, 1_000);
      expect((await ask()).projectIds).toEqual(members);
    });
  });

  it("adds the projects Engram's sleeps are paid as, for Engram alone", async () => {
    const sales = project("Sales");
    const studio = project("Studio");
    project("Untouched");
    memorySpace("shared-notes", [studio, sales]);
    memorySpace("coder-notes", [], "coder");
    // In every project by rule, so the space of the main agent has no project of its own.
    memorySpace("main-notes", [], "main");
    expect((await ask("engram")).projectIds).toEqual([DEFAULT_PROJECT_ID, home, sales, studio]);
    expect((await ask()).projectIds).toEqual([home]);
  });

  describe("refuses instead of answering with a shorter list", () => {
    it.each([
      ["the webhooks", "webhook_endpoints", "coder"],
      ["the Memory Spaces, for Engram,", "memory_systems", "engram"],
    ])("when %s can't be read", async (_what, table, agentId) => {
      getOrchestrationDb().exec(`DROP TABLE ${table}`);
      const answer = await ask(agentId);
      expect(answer.ok).toBe(false);
      expect(answer.projectIds).toBeUndefined();
    });

    it("when the scheduled jobs can't be read", async () => {
      listJobs = async () => {
        throw new Error("Failed to parse cron store");
      };
      expect(await ask()).toEqual({ ok: false, projectIds: undefined, message: "Failed to parse cron store" });
    });

    it("when the phone lines can't be read", async () => {
      const damaged = path.join(dir, "damaged-phone-lines.db");
      writeFileSync(damaged, "not a sqlite database");
      setPhoneLinesDbPathForTests(damaged);
      expect(await ask()).toEqual({ ok: false, projectIds: undefined, message: "phone line store unavailable" });
    });

    it.each([
      ["the memberships", "project_links"],
      ["the chats' projects", "session_projects"],
      ["the Trash", "trash_index"],
    ])("when %s can't be read", async (_what, table) => {
      chat("webchat:one", home);
      getPlayerOneDb().exec(`DROP TABLE ${table}`);
      const answer = await ask();
      expect(answer.ok).toBe(false);
      expect(answer.projectIds).toBeUndefined();
    });

    it("when the agent's chats can't be read", async () => {
      const damaged = path.join(dir, "damaged-sessions.db");
      writeFileSync(damaged, "not a sqlite database");
      setSessionsDbPathForTests(damaged);
      expect(await ask()).toEqual({ ok: false, projectIds: undefined, message: "sessions store unavailable" });
    });
  });

  it.each([undefined, "", "   ", 7])("refuses a request that names no agent (%j)", async (agentId) => {
    // `null` stands for the missing parameter, which `ask` would otherwise fill in.
    expect(await ask(agentId ?? null)).toMatchObject({ ok: false, message: "project_agent_id_required" });
  });

  describe("who may ask", () => {
    const app = { source: "arc", name: "notes", scopeProjectId: DEFAULT_PROJECT_ID };
    it.each<[string, GatewayClient | null]>([
      ["an agent's tool", clientNamed(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, AGENT_TOOL_CLIENT_DISPLAY_NAME)],
      ["the runtime's own backend client", clientNamed(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, "plugin")],
      [
        "a sandboxed agent's process, whatever client it names",
        clientNamed(GATEWAY_CLIENT_IDS.CONTROL_UI, undefined, { localRuntimeCapability: { agentId: "coder" } }),
      ],
      [
        "software with a platform token",
        clientNamed(GATEWAY_CLIENT_IDS.SOFTWARE, undefined, { platformCaller: { actor: "example" } }),
      ],
      ["a read-only paired device without admin", clientNamed(GATEWAY_CLIENT_IDS.CONTROL_UI)],
      ["an app no owner opened", clientNamed(GATEWAY_CLIENT_IDS.APP, undefined, { app })],
      ["a request with no connection", null],
    ])("refuses %s", async (_who, client) => {
      expect(await ask("coder", client)).toEqual({
        ok: false,
        projectIds: undefined,
        message: "project_chat_projects_operator_only",
      });
    });

    it("answers the operator's page, and an app the owner opened, which acts as the owner", async () => {
      expect((await ask()).projectIds).toEqual([home]);
      const owners = clientNamed(GATEWAY_CLIENT_IDS.APP, undefined, { app: { ...app, mintedByOwner: true } });
      expect((await ask("coder", owners)).projectIds).toEqual([home]);
    });
  });
});
