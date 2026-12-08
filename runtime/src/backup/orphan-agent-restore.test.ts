import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { resolvePlayerOneConfigHome, resolvePlayerOneConfigPath } from "../canon/paths.js";
import { sessionIndexSearch } from "../chat-catalog/session-index.js";
import { importChats, listChats } from "../chat-catalog/store.js";
import { resolveSessionTranscriptPath } from "../config/sessions/paths.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { getProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import { importConfirmCard } from "./agent-tools/import-confirm-card.js";
import { planWithLiveDependencies } from "./agent-tools/import-plan-run.js";
import { createImportApplyTool } from "./agent-tools/import-tools.js";
import { getApplier } from "./apply.js";
import type { FreshCheckSources } from "./fresh-check.js";
import { INSTANCE_ARCHIVE_PATHS, type ImportResolutionV7, type InstanceBundle } from "./full-contracts.js";
import {
  planImportV7,
  planImportV7WithOperations,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { applyImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { resetBackupJobNoticeCacheForTests } from "./job-notice.js";
import type { MasterManifestV2 } from "./manifest.js";
import { isKnownAgentOnTarget, knownTargetAgentIdsForDeps, type TargetAgentProbes } from "./orphan-agent-target.js";
import { flowArchiveSegment } from "./pack.js";
import { buildImportPlan } from "./planner.js";
import { getImport } from "./registry.js";
import { readRestoreState } from "./restore-state.js";
import { configureScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";
import { ZipPartWriter } from "./zip-stream.js";

const NOW = Date.now();
const TAG_ROW = { agentId: "main", tag: "Ops" };

let tmp: string;
let savedEnv: Record<string, string | undefined>;
let jobs: Map<string, PortableScheduledTask>;

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function emptyFreshSources(): Partial<FreshCheckSources> {
  return {
    listCandidates: async () => [],
    workspaceFacts: () => new Map(),
    projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
    channels: () => undefined,
    providerAccountIds: async () => [],
    apiKeys: () => [],
    vaultItems: async () => [],
    hostedSites: () => [],
    dynamicTools: async () => [],
    installedHooks: () => [],
    installedPlugins: () => [],
    a2aPairings: () => [],
    webhookEndpoints: () => [],
    phoneLines: () => [],
    teamChat: () => [],
    modelRouting: () => [],
    providerConnections: () => [],
    teams: () => [],
  };
}

function worldInUse(): Partial<FreshCheckSources> {
  return {
    ...emptyFreshSources(),
    listCandidates: async (type) => (type === "chat" ? [{ id: "existing-chat", name: "Existing" }] : []),
  };
}

interface ArchiveFixture {
  exportId?: string;
  includeInstance?: boolean;
  projects?: Array<{ sourceId: string; name: string; isDefault?: boolean }>;
  workspaces?: Array<{
    id: string;
    name: string;
    agentId?: string | null;
    deps?: string[];
    files?: Record<string, string>;
  }>;
  chats?: Array<{
    sessionKey: string;
    sessionId?: string;
    name: string;
    agentId: string;
    projectId?: string;
    firstText?: string;
    deps?: string[];
  }>;
  tasks?: Array<{ id: string; name: string; agentId?: string; deps?: string[] }>;
  /** Adds a corrupt (missing-file) agent entity to the raw manifest so validateStagedExport drops it. */
  corruptAgentIds?: string[];
  freshSources?: Partial<FreshCheckSources>;
}

async function stageAndPreview(options: ArchiveFixture): Promise<string> {
  const exportId = options.exportId ?? "exporphan1";
  const rec = createImportRecord("operator", { exportId, encrypted: false });
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];

  for (const agentId of options.corruptAgentIds ?? []) {
    // Declared in manifest.entities, but primary file is intentionally omitted
    // from the zip so validateStagedExport flags it as corrupt/unrestorable.
    entities.push({
      type: "agent",
      id: agentId,
      name: agentId,
      path: `agents/${agentId}/config.json`,
      sha256: sha("missing-bytes"),
      bytes: 13,
      deps: [],
      partNumber: 1,
    });
  }

  for (const ws of options.workspaces ?? []) {
    const meta = JSON.stringify({
      id: ws.id,
      slug: ws.id,
      name: ws.name,
      description: null,
      isDefault: 0,
      agentId: ws.agentId ?? null,
      kind: ws.agentId ? "agent" : "workspace",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const path = `workspaces/${ws.id}/metadata.json`;
    files.push([path, meta]);
    for (const [rel, content] of Object.entries(ws.files ?? {})) {
      files.push([`workspaces/${ws.id}/files/${rel}`, content]);
    }
    entities.push({
      type: "workspace",
      id: ws.id,
      name: ws.name,
      path,
      sha256: sha(meta),
      bytes: meta.length,
      deps: ws.deps ?? (ws.agentId ? [`agent:${ws.agentId}`] : []),
      partNumber: 1,
    });
  }

  for (const task of options.tasks ?? []) {
    const body = JSON.stringify({
      job: { id: task.id, name: task.name, enabled: true, agentId: task.agentId ?? "main" },
      requiresDeliveryReconnect: false,
    });
    const path = `scheduledTasks/${flowArchiveSegment(task.id)}/task.json`;
    files.push([path, body]);
    entities.push({
      type: "scheduledTask",
      id: task.id,
      name: task.name,
      path,
      sha256: sha(body),
      bytes: body.length,
      deps: task.deps ?? [],
      partNumber: 1,
    });
  }

  for (const chat of options.chats ?? []) {
    const segment = flowArchiveSegment(chat.sessionKey);
    const sessionId = chat.sessionId ?? `sess-${segment}`;
    const transcriptPath = `chats/${segment}/transcript.jsonl`;
    const bodyText = chat.firstText ?? `Transcript body for ${chat.name}`;
    const transcript =
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-09-30T09:00:00.000Z" })}\n` +
      `${JSON.stringify({ type: "message", message: { role: "user", content: bodyText } })}\n`;
    const chatPath = `chats/${segment}/chat.json`;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId,
      agentId: chat.agentId,
      projectId: chat.projectId ?? DEFAULT_PROJECT_ID,
      title: chat.name,
      titleSource: "user",
      catalogue: {
        firstText: bodyText,
        lastText: bodyText,
        messageCount: 1,
        createdAt: "2026-09-30T09:00:00.000Z",
        updatedAt: "2026-09-30T09:01:00.000Z",
      },
      transcript: { path: transcriptPath },
    });
    files.push([transcriptPath, transcript], [chatPath, chatJson]);
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.name,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: chatJson.length,
      deps: chat.deps ?? [`agent:${chat.agentId}`],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  if (options.includeInstance) {
    const logo = "restored brand logo";
    const configObject = { ui: { theme: "dark" } };
    const configJson = JSON.stringify(configObject);
    const tagRows = `${JSON.stringify(TAG_ROW)}\n`;
    const bundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false, // secret-scan-ok: boolean flag
      configKeys: Object.keys(configObject),
      files: [
        {
          censusKey: "path:state:branding",
          root: "state",
          path: "branding/logo.txt",
          archivePath: "instance/files/state/branding/logo.txt",
          bytes: logo.length,
          sha256: sha(logo),
          mode: null,
          secret: false,
        },
      ],
      databases: [],
      rows: [
        {
          censusKey: "table:orchestration.db:agent_tags",
          database: "orchestration.db",
          table: "agent_tags",
          archivePath: "instance/rows/orchestration.db/agent_tags.jsonl",
          columns: Object.keys(TAG_ROW),
          rowCount: 1,
          sha256: sha(tagRows),
          filter: null,
          secret: false,
        },
      ],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    const bundleJson = JSON.stringify(bundle);
    files.push(
      [INSTANCE_ARCHIVE_PATHS.primary, bundleJson],
      [INSTANCE_ARCHIVE_PATHS.config, configJson],
      ["instance/files/state/branding/logo.txt", logo],
      ["instance/rows/orchestration.db/agent_tags.jsonl", tagRows],
    );
    entities.push({
      type: "instance",
      id: "instance",
      name: "This instance",
      path: INSTANCE_ARCHIVE_PATHS.primary,
      sha256: sha(bundleJson),
      bytes: bundleJson.length,
      deps: [],
      partNumber: 1,
    });
  }

  const projects = [
    {
      sourceId: DEFAULT_PROJECT_ID,
      name: "Default",
      description: null,
      isDefault: true,
      defaultWorkspaceSourceId: null,
    },
    ...(options.projects ?? []).map((project) => ({
      sourceId: project.sourceId,
      name: project.name,
      description: null,
      isDefault: project.isDefault === true,
      defaultWorkspaceSourceId: null,
    })),
  ];

  // Attach any custom-project chats' workspaces via memberships if requested so
  // the custom project container is created during restore.
  const memberships: Array<Record<string, unknown>> = [];
  for (const project of options.projects ?? []) {
    const firstWs = options.workspaces?.find((ws) => !ws.agentId);
    if (firstWs) {
      memberships.push({
        sourceProjectId: project.sourceId,
        entityType: "workspace",
        sourceEntityId: firstWs.id,
        access: "use",
      });
    }
  }

  const manifest = {
    schemaVersion: 6,
    exportId,
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: "2026-09-30T09:00:00.000Z",
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    scope: options.includeInstance ? { kind: "instance" } : { kind: "allProjects" },
    projects,
    memberships,
    globalLinks: [],
    foldSourceConnections: [],
    entities,
    parts: [],
  };

  const writer = new ZipPartWriter({ outDir: importStagingDir(rec.id), exportId });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(rec.id, part.path, part.filename);

  startPreview(rec.id, {
    freshSources: options.freshSources ?? (options.includeInstance ? emptyFreshSources() : worldInUse()),
    runtimeVersion: VERSION,
    oldestMigrationRelease: null,
  });
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");
  return rec.id;
}

function writeConfigAgents(agents: Array<{ id: string; name: string }>): void {
  const cfgPath = resolvePlayerOneConfigPath();
  mkdirSync(join(cfgPath, ".."), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ agents: { list: agents } }, null, 2), "utf-8");
  invalidateAgentLocalResourcePrincipalCache();
}

function parseToolResult(res: { content?: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = res.content?.find((part) => part.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-orphan-agent-"));
  savedEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  process.env.PLAYER_ONE_CONFIG_PATH = join(tmp, "state", "1p.json");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(resolvePlayerOneConfigHome(), { recursive: true });
  writeConfigAgents([{ id: "main", name: "Main" }]);
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
  jobs = new Map();
  resetBackupJobNoticeCacheForTests();
  configureScheduledTaskAdapter({
    list: async () => [...jobs.values()],
    getJob: (id) => jobs.get(id),
    restorePortable: async (job) => {
      jobs.set(job.id, structuredClone(job));
      return job;
    },
    remove: async (id) => ({ removed: jobs.delete(id) }),
  });
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  rmSync(tmp, { recursive: true, force: true });
});

describe("soft orphan-agent restore (B2.1)", () => {
  it("full restore on a fresh Arc keeps orphan-agent chat and workspace, writes no agent, and makes the chat findable in list, search, and project", async () => {
    const PROJ_ALPHA = "11111111-1111-4111-8111-111111111111";
    const ORPHAN_CHAT = "agent:deleted-kimi:aa:hist-1";
    const ORPHAN_SESSION_ID = "sess-deleted-kimi-1";
    const id = await stageAndPreview({
      includeInstance: true,
      projects: [{ sourceId: PROJ_ALPHA, name: "Alpha Project" }],
      workspaces: [
        { id: "ws-shared", name: "Shared Workspace" },
        {
          id: "ws-deleted-kimi",
          name: "Kimi Old Workspace",
          agentId: "deleted-kimi",
          files: { "notes.md": "preserved orphan note" },
        },
      ],
      chats: [
        {
          sessionKey: ORPHAN_CHAT,
          sessionId: ORPHAN_SESSION_ID,
          name: "Old Kimi Architecture Chat",
          agentId: "deleted-kimi",
          projectId: PROJ_ALPHA,
          firstText: "quantum-pineapple-orphan-canary",
        },
      ],
    });

    const preview = readRestoreState(getImport(id)!).preview!;
    expect(preview.counts.missingDep).toBe(0);
    expect(preview.orphanAgentCounts).toEqual({ chat: 1, workspace: 1 });

    const planned = await planWithLiveDependencies(id, {}, { freshSources: emptyFreshSources() });
    expect(planned.fullRestore).toBe(true);
    expect(planned.plan.warnings.filter((w) => w.blocking)).toEqual([]);
    expect(planned.plan.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "orphan_agent",
          entityKey: `chat:${ORPHAN_CHAT}`,
          dependencyKey: "agent:deleted-kimi",
          blocking: false,
        }),
        expect.objectContaining({
          code: "orphan_agent",
          entityKey: "workspace:ws-deleted-kimi",
          dependencyKey: "agent:deleted-kimi",
          blocking: false,
        }),
      ]),
    );
    expect(planned.orphanAgentByKind).toEqual({ chat: 1, workspace: 1 });

    // Confirm card carries the plain orphan-agent line.
    const applyTool = createImportApplyTool(
      { agentId: "main", sessionKey: "agent:main:main", platformVersion: VERSION },
      { freshSources: emptyFreshSources() },
    );
    const cardRes = parseToolResult((await applyTool.execute("card-1", { importId: id })) as never);
    expect(cardRes.status).toBe("needs_confirmation");
    expect((cardRes.card as { summary: string }).summary).toContain(
      "1 chat and 1 workspace from agents that no longer exist come in as they are.",
    );

    await startApply(
      id,
      {
        resolution: planned.resolution,
        planDigest: planned.plan.planDigest,
      },
      {
        requestRestart: async () => "manual",
        checks: {
          freshSources: emptyFreshSources(),
          ownTraces: planned.ownTraces,
          runtimeVersion: VERSION,
          oldestMigrationRelease: null,
        },
      },
    );
    await settledBackgroundWork(id);

    const rec = getImport(id)!;
    expect(rec.status, rec.error ?? "").toBe("awaiting_restart");

    // No agent was created for the deleted agent id.
    expect(getApplier("agent").exists("deleted-kimi")).toBe(false);

    // Workspace restored with its original agentId and file on disk.
    const wsRow = getOrchestrationDb()
      .prepare("SELECT id, agentId, localPath FROM workspaces WHERE id = ?")
      .get("ws-deleted-kimi") as { id: string; agentId: string | null; localPath: string } | undefined;
    expect(wsRow?.agentId).toBe("deleted-kimi");
    expect(readFileSync(join(wsRow!.localPath, "notes.md"), "utf-8")).toBe("preserved orphan note");

    // Chat transcript on disk, findable in list, search, and its project.
    const transcriptPath = resolveSessionTranscriptPath(ORPHAN_SESSION_ID, "deleted-kimi");
    expect(existsSync(transcriptPath)).toBe(true);
    expect(getProject(PROJ_ALPHA)).not.toBeNull();
    expect(listChats().some((chat) => chat.sessionKey === ORPHAN_CHAT)).toBe(true);
    expect(listChats({ projectId: PROJ_ALPHA }).some((chat) => chat.sessionKey === ORPHAN_CHAT)).toBe(true);
    expect(sessionIndexSearch("quantum-pineapple-orphan-canary").some((hit) => hit.sessionKey === ORPHAN_CHAT)).toBe(
      true,
    );
  });

  it("Backups page missingDeps: skip keeps orphan-agent items while still skipping a real missing non-agent dep on the same archive; abort still aborts on the real dep", async () => {
    const ORPHAN_CHAT = "agent:dev-fake-1:aa:chat-1";
    const mixedId = await stageAndPreview({
      exportId: "expmixed1",
      includeInstance: true,
      workspaces: [
        { id: "ws-orphan", name: "Dev Fake WS", agentId: "dev-fake-1" },
        { id: "ws-broken-skill", name: "Needs Missing Skill", deps: ["skill:missing-skill"] },
      ],
      chats: [{ sessionKey: ORPHAN_CHAT, name: "Dev Fake Chat", agentId: "dev-fake-1" }],
    });

    // Real missing non-agent dependency STILL aborts under missingDeps: "abort", naming ONLY the real dep item.
    await expect(
      applyImport(mixedId, {
        perEntity: {},
        missingDeps: "abort",
      }),
    ).rejects.toThrow("missing dependencies: workspace:ws-broken-skill");

    // On the same archive under the Backups page's missingDeps: "skip",
    // the real missing-dep item is skipped + keeps its blocking missing_dependency warning,
    // while orphan-agent items stay operation: "create" with only non-blocking orphan_agent warnings.
    const pageResolution: ImportResolutionV7 = {
      defaultCollision: "overwrite",
      missingDeps: "skip",
      selection: { mode: "all", except: [] },
    };
    const mixedPlan = planImportV7WithOperations(mixedId, pageResolution);
    expect(mixedPlan.operations.find((op) => op.sourceKey === "workspace:ws-broken-skill")?.operation).toBe("skip");
    expect(mixedPlan.operations.find((op) => op.sourceKey === "workspace:ws-orphan")?.operation).toBe("create");
    expect(mixedPlan.operations.find((op) => op.sourceKey === `chat:${ORPHAN_CHAT}`)?.operation).toBe("create");
    expect(mixedPlan.response.warnings.filter((w) => w.blocking)).toEqual([
      expect.objectContaining({
        code: "missing_dependency",
        entityKey: "workspace:ws-broken-skill",
        dependencyKey: "skill:missing-skill",
        blocking: true,
      }),
    ]);

    // When the real broken item is left out (or absent, as on a normal full backup),
    // the Backups page's missingDeps: "skip" applies cleanly and restores BOTH orphan items.
    const pageCleanResolution: ImportResolutionV7 = {
      defaultCollision: "overwrite",
      missingDeps: "skip",
      selection: { mode: "all", except: ["workspace:ws-broken-skill"] },
    };
    const cleanPlan = planImportV7(mixedId, pageCleanResolution);
    expect(cleanPlan.warnings.filter((w) => w.blocking)).toEqual([]);
    await startApply(
      mixedId,
      {
        resolution: pageCleanResolution,
        planDigest: cleanPlan.planDigest,
      },
      {
        requestRestart: async () => "manual",
        checks: {
          freshSources: emptyFreshSources(),
          runtimeVersion: VERSION,
          oldestMigrationRelease: null,
        },
      },
    );
    await settledBackgroundWork(mixedId);

    const rec = getImport(mixedId)!;
    expect(rec.status, rec.error ?? "").toBe("awaiting_restart");
    expect(getApplier("workspace").exists("ws-orphan")).toBe(true);
    expect(getApplier("chat").exists(ORPHAN_CHAT)).toBe(true);
    expect(getApplier("workspace").exists("ws-broken-skill")).toBe(false);
    expect(getApplier("agent").exists("dev-fake-1")).toBe(false);
  });

  it("merge into an Arc in use restores orphan-agent items as-is while still auto-mapping live agents", async () => {
    writeConfigAgents([
      { id: "main", name: "Main" },
      { id: "live-coder", name: "Live Coder" },
    ]);
    const ORPHAN_CHAT = "agent:deleted-opencode:aa:merge-1";
    const LIVE_CHAT = "agent:live-coder:aa:merge-2";
    const id = await stageAndPreview({
      includeInstance: false,
      workspaces: [{ id: "ws-deleted-opencode", name: "OpenCode WS", agentId: "deleted-opencode" }],
      chats: [
        { sessionKey: ORPHAN_CHAT, name: "Old OpenCode Chat", agentId: "deleted-opencode" },
        { sessionKey: LIVE_CHAT, name: "Live Coder Chat", agentId: "live-coder" },
      ],
    });

    const planned = await planWithLiveDependencies(id, {}, { freshSources: worldInUse() });
    expect(planned.fullRestore).toBe(false);
    expect(planned.plan.warnings.filter((w) => w.blocking)).toEqual([]);
    expect(planned.autoMapped).toEqual({ "agent:live-coder": "live-coder" });
    expect(planned.orphanAgentByKind).toEqual({ chat: 1, workspace: 1 });

    await startApply(id, { resolution: planned.resolution, planDigest: planned.plan.planDigest });
    await settledBackgroundWork(id);

    expect(getImport(id)?.status, getImport(id)?.error ?? "").toBe("applied");
    expect(listChats().some((chat) => chat.sessionKey === ORPHAN_CHAT)).toBe(true);
    expect(listChats().some((chat) => chat.sessionKey === LIVE_CHAT)).toBe(true);
    expect(getApplier("workspace").exists("ws-deleted-opencode")).toBe(true);
    expect(getApplier("agent").exists("deleted-opencode")).toBe(false);
  });

  it("refuses reserved, invalid, harness, session-known, and corrupt-archive agents as blocking missing_dependency (never orphan_agent)", async () => {
    // 1) Register a harness agent NOT in 1p.json (`agy-pc`).
    await setAgentHarness(defaultAgentHarnessRow("agy-pc", "antigravity"));
    // 2) Seed a live session in session_index for an internal runtime agent NOT in 1p.json (`manager`).
    importChats([
      {
        sessionKey: "agent:manager:subagent:live-1",
        sessionId: "sess-manager-live-1",
        agentId: "manager",
        title: "Live Manager",
        createdAt: "2026-09-30T09:00:00.000Z",
        updatedAt: "2026-09-30T09:00:00.000Z",
      },
    ]);

    const cases: Array<{ label: string; agentId: string; corrupt?: boolean }> = [
      { label: "reserved system agent engram", agentId: "engram" },
      { label: "reserved system agent passthrough", agentId: "passthrough" },
      { label: "seeded harness agent claude", agentId: "claude" },
      { label: "reserved default agent id", agentId: "default" },
      { label: "non-canonical uppercase agent id", agentId: "BadCase" },
      { label: "path traversal agent id", agentId: "../evil" },
      { label: "harness-table agent absent from 1p.json", agentId: "agy-pc" },
      { label: "session-index runtime agent absent from 1p.json", agentId: "manager" },
      { label: "corrupt/tampered agent present in raw manifest", agentId: "corrupt-bot", corrupt: true },
    ];

    for (const [idx, tc] of cases.entries()) {
      const chatKey = `agent:${tc.agentId}:aa:planted-${idx}`;
      const id = await stageAndPreview({
        exportId: `expsec${idx}`,
        includeInstance: false,
        corruptAgentIds: tc.corrupt ? [tc.agentId] : [],
        chats: [{ sessionKey: chatKey, name: `Planted ${tc.label}`, agentId: tc.agentId }],
      });

      const planned = await planWithLiveDependencies(id, {}, { freshSources: worldInUse() });
      expect(
        planned.plan.warnings.some(
          (w) => w.code === "missing_dependency" && w.dependencyKey === `agent:${tc.agentId}` && w.blocking === true,
        ),
        tc.label,
      ).toBe(true);
      expect(
        planned.plan.warnings.some((w) => w.code === "orphan_agent" && w.dependencyKey === `agent:${tc.agentId}`),
        tc.label,
      ).toBe(false);
    }
  });

  it("formats confirm card orphan-agent line cleanly for singular and plural counts on both full restore and merge", () => {
    const noneCard = importConfirmCard({
      importId: "imp-none",
      planDigest: "d0",
      kinds: { chat: { create: 1, overwrite: 0 } },
      untouched: 0,
      fullRestore: false,
      includesSecrets: false,
    });
    expect(noneCard.summary).not.toContain("no longer exist");

    const fullCard = importConfirmCard({
      importId: "imp-full",
      planDigest: "d1",
      kinds: {
        chat: { create: 38, overwrite: 0 },
        workspace: { create: 8, overwrite: 0 },
        instance: { create: 1, overwrite: 0 },
      },
      untouched: 0,
      orphanAgentByKind: { chat: 38, workspace: 8 },
      fullRestore: true,
      includesSecrets: true,
    });
    expect(fullCard.summary).toContain(
      "38 chats and 8 workspaces from agents that no longer exist come in as they are.",
    );

    const mergeCard = importConfirmCard({
      importId: "imp-merge",
      planDigest: "d2",
      kinds: { chat: { create: 1, overwrite: 0 } },
      untouched: 0,
      orphanAgentByKind: { chat: 1 },
      fullRestore: false,
      includesSecrets: false,
    });
    expect(mergeCard.summary).toContain("1 chat from an agent that no longer exists comes in as it is.");
  });

  it("fails closed when any target-agent authority probe throws, keeping the dep blocking missing_dependency", () => {
    const allClearProbes: TargetAgentProbes = {
      existsInConfig: () => false,
      existsInPrincipalCache: () => false,
      existsInHarnessStore: () => false,
      existsInProfile: () => false,
      existsInChatCatalog: () => false,
      existsInSessionStore: () => false,
    };

    const chatEntity = {
      type: "chat" as const,
      id: "agent:deleted-bot:aa:c1",
      name: "Deleted Bot Chat",
      path: "chats/deleted-bot-c1/chat.json",
      sha256: sha("chat"),
      bytes: 4,
      partNumber: 1,
      deps: ["agent:deleted-bot"],
    };

    const manifestFor = (exportId: string): MasterManifestV2 => ({
      schemaVersion: 6,
      exportId,
      partNumber: 1,
      partCount: 1,
      platformVersion: VERSION,
      createdAt: "2026-09-30T09:00:00.000Z",
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [],
      entities: [chatEntity],
      memberships: [],
      parts: [],
    });

    // Control: when all six probes cleanly report absent, the dep is a soft non-blocking orphan_agent.
    expect(isKnownAgentOnTarget("deleted-bot", allClearProbes)).toBe(false);
    const softPlan = buildImportPlan({
      manifest: manifestFor("exp-failclosed-ok"),
      target: { projects: [], entities: [] },
      resolution: { defaultCollision: "overwrite", missingDeps: "abort" },
      knownTargetAgentIds: knownTargetAgentIdsForDeps(chatEntity.deps, allClearProbes),
    });
    expect(softPlan.warnings).toEqual([
      expect.objectContaining({
        code: "orphan_agent",
        dependencyKey: "agent:deleted-bot",
        blocking: false,
      }),
    ]);

    // Fail-closed: a throw from ANY of the six probes marks the agent known -> blocking missing_dependency.
    const probeNames: Array<keyof TargetAgentProbes> = [
      "existsInConfig",
      "existsInPrincipalCache",
      "existsInHarnessStore",
      "existsInProfile",
      "existsInChatCatalog",
      "existsInSessionStore",
    ];
    for (const probeName of probeNames) {
      const brokenProbes: TargetAgentProbes = {
        ...allClearProbes,
        [probeName]: () => {
          throw new Error(`${probeName} failed (DB locked)`);
        },
      };
      expect(isKnownAgentOnTarget("deleted-bot", brokenProbes), probeName).toBe(true);
      const knownIds = knownTargetAgentIdsForDeps(chatEntity.deps, brokenProbes);
      expect(knownIds.has("deleted-bot"), probeName).toBe(true);

      const blockedPlan = buildImportPlan({
        manifest: manifestFor(`exp-failclosed-${probeName}`),
        target: { projects: [], entities: [] },
        resolution: { defaultCollision: "overwrite", missingDeps: "abort" },
        knownTargetAgentIds: knownIds,
      });
      expect(blockedPlan.warnings, probeName).toEqual([
        expect.objectContaining({
          code: "missing_dependency",
          dependencyKey: "agent:deleted-bot",
          blocking: true,
        }),
      ]);
    }
  });
});
