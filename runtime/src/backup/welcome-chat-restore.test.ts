import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  injectAttemptInboundSystemContext,
  installAttemptReplyTimeContext,
  persistAttemptTranscriptSystemEntries,
} from "../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import {
  flushSessionManagerWithoutAssistant,
  prepareSessionManagerForRun,
} from "../agents/pi-embedded-runner/session-manager-init.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { getChat, importChats, listChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/io.js";
import { resolveSessionTranscriptPath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb } from "../config/sessions/sessions-db.js";
import { createSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { SIDEKICK_ENTRY_TYPE } from "../infra/sidekick-session-lines.js";
import { registerMemorySystem } from "../knowledge/memory-systems.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../platform/onboarding-constants.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { setProjectDefaultWorkspace, setProjectLink } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { restoreChatSession, sessionStorePathForAgent } from "../sessions/session-restore.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import {
  MID_TURN_MESSAGE_CUSTOM_TYPE,
  MODEL_SNAPSHOT_CUSTOM_TYPE,
  THINKING_SNAPSHOT_CUSTOM_TYPE,
} from "../sessions/transcript-records.js";
import { UI_CARD_EDITS_DDL } from "../ui-cards/card-edits-store.js";
import { UI_INSTANCES_DDL } from "../ui-cards/store.js";
import { VERSION } from "../version.js";
import { checkFresh, type FreshCheckOwnTraces, type FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  type FreshCheckResult,
  type ImportResolutionV7,
  type InstanceBundle,
} from "./full-contracts.js";
import {
  planImportV7,
  planImportV7WithOperations,
  RestoreRequestError,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { flowArchiveSegment } from "./pack.js";
import { getImport } from "./registry.js";
import { buildImportStatusResponse, readRestoreState } from "./restore-state.js";
import { isUntouchedArcWelcomeChat } from "./welcome-chat.js";
import { ZipPartWriter } from "./zip-stream.js";

const at = () => new Date("2026-10-01T12:00:00.000Z");
const NOW = "2026-10-01T09:00:00.000Z";
const NOW_MS = 1_759_309_200_000;
const ACCESS = JSON.stringify({
  audience: "internal",
  owners: ["main"],
  agents: { "*": { r: false, w: false, s: false }, main: { r: true, w: true, s: true } },
});

const FULL_RESTORE_PAGE_RESOLUTION: ImportResolutionV7 = {
  missingDeps: "skip",
  defaultCollision: "overwrite",
  selection: { mode: "all", except: [] },
};

let tmp: string;
let savedEnv: Record<string, string | undefined>;

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function findings(result: FreshCheckResult) {
  return result.fresh ? [] : result.findings;
}

function workspacePath(id: string): string {
  return join(tmp, "workspaces", id);
}

function insertWorkspace(row: {
  id: string;
  slug: string;
  name: string;
  agentId: string | null;
  files?: Record<string, string>;
}): void {
  const localPath = workspacePath(row.id);
  mkdirSync(localPath, { recursive: true });
  for (const [name, content] of Object.entries(row.files ?? {})) {
    mkdirSync(join(localPath, name, ".."), { recursive: true });
    writeFileSync(join(localPath, name), content);
  }
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(row.id, row.slug, row.name, localPath, row.agentId, row.agentId ? "agent" : "workspace", NOW, NOW),
    );
}

function bootTarget(): void {
  writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH!,
    JSON.stringify({
      agents: {
        list: [
          { id: "main", name: "Main", workspace: workspacePath("tgt-main") },
          { id: "engram", name: "Engram", workspace: workspacePath("tgt-engram") },
        ],
      },
    }),
  );
  clearConfigCache();
  insertWorkspace({
    id: "tgt-main",
    slug: "main",
    name: "main",
    agentId: "main",
    files: { "SOUL.md": "the target's main" },
  });
  insertWorkspace({
    id: "tgt-engram",
    slug: "engram",
    name: "engram",
    agentId: "engram",
    files: { "NOTES.md": "the target's engram" },
  });
  insertWorkspace({
    id: "tgt-main-mem",
    slug: "main-mem",
    name: "main-mem",
    agentId: null,
    files: {
      "README.md": "# Main memory\n\nWhat Main remembers.\n",
      "READ.md": "Read it.\n",
      "WRITE.md": "Write it.\n",
      "system/access.json": ACCESS,
    },
  });
  registerMemorySystem({
    slug: "main-mem",
    workspace_path: workspacePath("tgt-main-mem"),
    system_root: workspacePath("tgt-main-mem"),
    fold_project: null,
    fold_project_id: null,
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
  });
  insertWorkspace({
    id: "tgt-home",
    slug: "default",
    name: "Default",
    agentId: null,
    files: { "plan.md": "the target's home" },
  });
  setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "workspace", entityId: "tgt-home", access: "manage" });
  setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "tgt-home");
  getOrchestrationDb()
    .prepare(
      `INSERT INTO contacts (id, listId, displayName, kind, isPrimary, createdAt, updatedAt)
       VALUES ('c-target', 'list_main', 'Target Person', 'external', 0, ?, ?)`,
    )
    .run(NOW, NOW);
}

function assistantGreetingMessage(text: string, timestamp = NOW_MS + 5_000) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "anthropic-messages" as const,
    provider: "anthropic",
    model: "claude-sonnet",
    usage: {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp,
  };
}

function initTranscriptHeader(transcriptPath: string, sessionId: string): void {
  mkdirSync(join(transcriptPath, ".."), { recursive: true });
  const header = createSessionTranscriptHeader({ sessionId });
  writeFileSync(transcriptPath, `${JSON.stringify(header)}\n`, "utf-8");
}

function appendReplyTimeContextViaRunner(
  sessionManager: SessionManager,
  sessionKey: string,
  priorMessages: unknown[] = [],
): void {
  let listener: ((event: { type: string }) => void) | undefined;
  const agent = {
    state: { messages: priorMessages },
    subscribe: (fn: (event: { type: string }) => void) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    steeringQueue: { drain: () => [] as unknown[] },
    followUpQueue: { drain: () => [] as unknown[] },
  };
  const remove = installAttemptReplyTimeContext({
    agentId: "main",
    sessionKey,
    agent: agent as never,
  });
  listener?.({ type: "agent_start" });
  const drained = agent.steeringQueue.drain() as Array<{
    customType: string;
    content: string;
    display: boolean;
    details?: Record<string, unknown>;
  }>;
  remove?.();
  for (const record of drained) {
    sessionManager.appendCustomMessageEntry(record.customType, record.content, record.display, record.details);
  }
}

/**
 * Writes a welcome-chat transcript using the embedded runner's own persistence
 * helpers: pre-kickoff Sidekick note (`persistAttemptTranscriptSystemEntries`),
 * pre-kickoff inbound context (`injectAttemptInboundSystemContext`), kickoff
 * entry (`buildSystemEntryMessage`), first-turn reply-time context
 * (`installAttemptReplyTimeContext`), passive snapshots, and assistant reply.
 */
async function writeRealGreetingTranscript(params: {
  transcriptPath: string;
  sessionId: string;
  sessionKey?: string;
  includePreKickoffSidekick?: boolean;
  includePreKickoffInboundContext?: boolean;
  retried?: boolean;
}): Promise<void> {
  const sessionKey = params.sessionKey ?? ONBOARDING_SESSION_KEY;
  mkdirSync(join(params.transcriptPath, ".."), { recursive: true });
  const rawManager = SessionManager.open(params.transcriptPath);
  await prepareSessionManagerForRun({
    sessionManager: rawManager,
    sessionFile: params.transcriptPath,
    hadSessionFile: false,
    sessionId: params.sessionId,
    cwd: tmp,
  });
  const manager = guardSessionManager(rawManager, { sessionKey });
  const liveAgent = { state: { messages: [] as unknown[] } };
  const inboundSession = {
    sendCustomMessage: async (message: {
      customType: string;
      content: string;
      display: false;
      details: { source: "request_context" };
    }) => {
      manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
    },
  };

  if (params.includePreKickoffSidekick !== false) {
    const line = "[Sidekick on Work PC: Full access]";
    persistAttemptTranscriptSystemEntries({
      agentId: "main",
      entries: [
        {
          type: SIDEKICK_ENTRY_TYPE,
          text: line,
          rollupKey: "sidekick-mode:node-1",
          modelContextLimit: 1,
          data: { nodeId: "node-1", computer: "Work PC", mode: "full-access", line },
          idempotencyKey: "sidekick-line:node-1:up:abc",
        },
      ],
      resumeFailedTurn: false,
      runId: "run-greet-1",
      sessionManager: manager,
      agent: liveAgent as never,
      warn: () => {},
    });
  }

  if (params.includePreKickoffInboundContext !== false) {
    await injectAttemptInboundSystemContext({
      agentId: "main",
      inboundSystemContext: "Operator browser hint: en-US, UTC",
      resumeFailedTurn: false,
      session: inboundSession,
    });
  }

  manager.appendCustomEntry(MODEL_SNAPSHOT_CUSTOM_TYPE, {
    timestamp: NOW_MS,
    provider: "anthropic",
    modelId: "claude-sonnet",
  });
  manager.appendCustomEntry(THINKING_SNAPSHOT_CUSTOM_TYPE, {
    timestamp: NOW_MS,
    thinkingLevel: "low",
  });

  manager.appendMessage(
    buildSystemEntryMessage({
      type: ONBOARDING_KICKOFF_TYPE,
      text: "Introduce yourself warmly.",
      severity: "info",
      rollupKey: "onboarding:kickoff",
      modelContextLimit: 1,
      data: { source: "onboarding", event: "kickoff", attempt: 1 },
      idempotencyKey: `onboarding-kickoff:${params.sessionId}:initial`,
      now: NOW_MS + 1_000,
    }),
  );
  appendReplyTimeContextViaRunner(manager, sessionKey);

  if (params.retried) {
    manager.appendMessage(
      buildSystemEntryMessage({
        type: "api-error",
        text: "Provider temporarily unavailable.",
        severity: "error",
        idempotencyKey: `onboarding-fail:${params.sessionId}:1`,
        now: NOW_MS + 2_000,
      }),
    );
    manager.appendCustomEntry("player-one:prompt-error", {
      timestamp: NOW_MS + 2_000,
      error: "503 Service Unavailable",
    });

    // Retry attempt 2: second inbound context + second kickoff + reply-time context.
    await injectAttemptInboundSystemContext({
      agentId: "main",
      inboundSystemContext: "Retry attempt context",
      resumeFailedTurn: false,
      session: inboundSession,
    });
    manager.appendMessage(
      buildSystemEntryMessage({
        type: ONBOARDING_KICKOFF_TYPE,
        text: "Introduce yourself warmly.",
        severity: "info",
        rollupKey: "onboarding:kickoff",
        modelContextLimit: 1,
        data: { source: "onboarding", event: "kickoff", attempt: 2 },
        idempotencyKey: `onboarding-kickoff:${params.sessionId}:retry:1`,
        now: NOW_MS + 3_000,
      }),
    );
    appendReplyTimeContextViaRunner(manager, sessionKey);
  }

  manager.appendMessage(assistantGreetingMessage("Hi! Welcome to Arc. What should I call you?"));
}

async function registerSeededChat(params: {
  sessionKey: string;
  sessionId: string;
  title?: string;
  titleSource?: "user" | "auto" | "derived" | "system";
  lastExternalUserAt?: string | null;
  storeSessionId?: string;
  skipStoreEntry?: boolean;
  importedAt?: number;
}): Promise<{ transcriptPath: string; storePath: string }> {
  const agentId = "main";
  const transcriptPath = resolveSessionTranscriptPath(params.sessionId, agentId);
  const storePath = sessionStorePathForAgent(agentId);
  if (!params.skipStoreEntry) {
    await SessionStore.replace(storePath, params.sessionKey, {
      sessionId: params.storeSessionId ?? params.sessionId,
      updatedAt: NOW_MS,
      ...(params.importedAt !== undefined ? { importedAt: params.importedAt } : {}),
    });
    if (params.title !== undefined) {
      await SessionStore.setTitle(storePath, params.sessionKey, params.title, params.titleSource ?? "system", {
        publish: false,
      });
    }
  }
  const db = getPlayerOneDb();
  db.prepare("INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)").run(
    params.sessionKey,
    DEFAULT_PROJECT_ID,
    NOW,
  );
  importChats([
    {
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId,
      title: params.title ?? null,
      titleSource: params.titleSource ?? "system",
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
  if (params.lastExternalUserAt !== undefined) {
    db.prepare("UPDATE session_index SET lastExternalUserAt = ? WHERE sessionKey = ?").run(
      params.lastExternalUserAt,
      params.sessionKey,
    );
  }
  return { transcriptPath, storePath };
}

async function seedRealUntouchedWelcomeChat(
  sessionId = "tgt-welcome-1",
  options?: { retried?: boolean },
): Promise<{ transcriptPath: string; storePath: string; transcriptText: string }> {
  const transcriptPath = resolveSessionTranscriptPath(sessionId, "main");
  await writeRealGreetingTranscript({ transcriptPath, sessionId, retried: options?.retried });
  const seeded = await registerSeededChat({
    sessionKey: ONBOARDING_SESSION_KEY,
    sessionId,
    title: "Welcome",
    titleSource: "system",
  });
  return { ...seeded, transcriptText: readFileSync(transcriptPath, "utf-8") };
}

function insertUiCard(params: {
  uiId: string;
  sessionKey: string;
  state: "open" | "pending" | "answered" | "closed";
  round?: number;
  answeredEntryId?: string | null;
}): void {
  const db = getPlayerOneDb();
  db.exec(UI_INSTANCES_DDL);
  db.prepare(
    `INSERT INTO ui_instances
       (ui_id, version, catalogue, session_key, title, spec_json, data_json, final_actions_json,
        wait, round, revision, state, chat_pending, created_at, updated_at, answered_entry_id)
     VALUES (?, '0.9', 'basic', ?, 'Welcome card', '{}', '{}', '["submit"]', 1, ?, 1, ?, 0, ?, ?, ?)`,
  ).run(params.uiId, params.sessionKey, params.round ?? 1, params.state, NOW, NOW, params.answeredEntryId ?? null);
}

function insertQueueRow(params: {
  deliveryId: string;
  sessionKey: string;
  inputKind: "user" | "system";
  payload: Record<string, unknown>;
  composerItem?: number;
}): void {
  const db = getPlayerOneDb();
  db.prepare(
    `INSERT INTO session_input_queue
       (delivery_id, session_key, idempotency_key, input_kind, payload_json, attempts,
        available_at, created_at, updated_at, composer_item, item_kind)
     VALUES (?, ?, ?, ?, ?, 0, 1759309200000, 1759309200000, 1759309200000, ?, 'message')`,
  ).run(
    params.deliveryId,
    params.sessionKey,
    `idem-${params.deliveryId}`,
    params.inputKind,
    JSON.stringify(params.payload),
    params.composerItem ?? 0,
  );
}

/** Real chat candidate listing from 1p.db with clean boot defaults for every other store. */
function realChatFreshSources(): Partial<FreshCheckSources> {
  return {
    listCandidates: async (type) => {
      if (type === "chat") {
        return listChats().map((chat) => ({ id: chat.sessionKey, name: chat.title ?? chat.sessionKey }));
      }
      return [];
    },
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

function workspaceMeta(id: string, slug: string, agentId: string | null): string {
  return JSON.stringify({
    id,
    slug,
    name: slug,
    description: null,
    isDefault: 0,
    agentId,
    kind: agentId ? "agent" : "workspace",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function stageFullBackup(
  importId: string,
  options?: {
    chats?: Array<{
      sessionKey: string;
      sessionId?: string;
      title: string;
    }>;
  },
): Promise<void> {
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];
  const entity = (type: string, id: string, name: string, path: string, content: string, deps: string[] = []) => {
    files.push([path, content]);
    entities.push({ type, id, name, path, sha256: sha(content), bytes: content.length, deps, partNumber: 1 });
  };
  const agent = (id: string, name: string, workspaceId: string, workspaceFiles: Record<string, string>) => {
    entity("agent", id, name, `agents/${id}/config.json`, JSON.stringify({ id, name }));
    files.push([`agents/${id}/workspace-row.json`, workspaceMeta(workspaceId, id, id)]);
    for (const [fileName, content] of Object.entries(workspaceFiles)) {
      files.push([`agents/${id}/workspace/${fileName}`, content]);
    }
  };
  const workspace = (id: string, slug: string, agentId: string | null, workspaceFiles: Record<string, string>) => {
    entity(
      "workspace",
      id,
      slug,
      `workspaces/${id}/metadata.json`,
      workspaceMeta(id, slug, agentId),
      agentId ? [`agent:${agentId}`] : [],
    );
    for (const [fileName, content] of Object.entries(workspaceFiles)) {
      files.push([`workspaces/${id}/files/${fileName}`, content]);
    }
  };

  agent("main", "Jarvis", "src-main", { "SOUL.md": "the source's main" });
  agent("engram", "Engram", "src-engram", { "NOTES.md": "the source's engram" });
  workspace("src-main", "main", "main", { "SOUL.md": "the source's main" });
  workspace("src-engram", "engram", "engram", { "NOTES.md": "the source's engram" });
  workspace("src-main-mem", "main-mem", null, {});
  workspace("src-home", "default", null, { "plan.md": "the source's home" });

  const space = flowArchiveSegment("main-mem");
  entity(
    "memorySystem",
    "main-mem",
    "Main memory",
    `memorySystems/${space}/metadata.json`,
    JSON.stringify({
      slug: "main-mem",
      workspaceId: "src-main-mem",
      rootRelativeToWorkspace: "",
      isLegacyEngram: false,
    }),
    ["workspace:src-main-mem"],
  );
  for (const [name, content] of Object.entries({
    "README.md": "# Main memory\n\nWhat Main remembers.\n",
    "READ.md": "Read it.\n",
    "WRITE.md": "Write it.\n",
    "system/access.json": ACCESS,
  })) {
    files.push([`memorySystems/${space}/files/${name}`, content]);
  }

  for (const chat of options?.chats ?? []) {
    const seg = flowArchiveSegment(chat.sessionKey);
    const sessionId = chat.sessionId ?? `src-${seg}`;
    const transcriptPath = `chats/${seg}/transcript.jsonl`;
    const transcript =
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: NOW })}\n` +
      `${JSON.stringify({
        type: "message",
        id: "src-user",
        parentId: null,
        timestamp: NOW,
        message: { role: "user", content: "Hi from the old Arc", timestamp: NOW_MS },
      })}\n`;
    const chatPath = `chats/${seg}/chat.json`;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId,
      agentId: "main",
      projectId: DEFAULT_PROJECT_ID,
      title: chat.title,
      titleSource: "user",
      transcript: { path: transcriptPath },
    });
    files.push([transcriptPath, transcript], [chatPath, chatJson]);
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.title,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: chatJson.length,
      deps: [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  entity(
    "contactList",
    "list_main",
    "Main",
    `contactLists/${flowArchiveSegment("list_main")}/bundle.json`,
    JSON.stringify({
      list: { id: "list_main", name: "Main", description: null, createdAt: NOW, updatedAt: NOW },
      contacts: [],
      channels: [],
    }),
  );

  const bundle: InstanceBundle = {
    bundleVersion: 1,
    sourceRuntimeVersion: VERSION,
    sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
    includesSecrets: false,
    configKeys: ["ui"],
    files: [],
    databases: [],
    rows: [],
    vault: null,
    omitted: { vaultItems: [], secretStores: [] },
    unclassified: [],
    sourceA2aOrigin: null,
  };
  files.push([INSTANCE_ARCHIVE_PATHS.config, JSON.stringify({ ui: { theme: "dark" } })]);
  entity("instance", "instance", "This instance", INSTANCE_ARCHIVE_PATHS.primary, JSON.stringify(bundle));

  const manifest = {
    schemaVersion: 6,
    exportId: "expwelcome",
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: NOW,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [
      {
        sourceId: DEFAULT_PROJECT_ID,
        name: "Default",
        description: null,
        defaultWorkspaceSourceId: "src-home",
        isDefault: true,
      },
    ],
    memberships: [
      { sourceProjectId: DEFAULT_PROJECT_ID, entityType: "workspace", sourceEntityId: "src-home", access: "manage" },
    ],
    foldSourceConnections: [],
    globalLinks: [],
    entities,
    parts: [],
  };
  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expwelcome" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-welcome-chat-"));
  savedEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    WORKSPACE_BASE_PATH: process.env.WORKSPACE_BASE_PATH,
  };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  process.env.PLAYER_ONE_CONFIG_PATH = join(tmp, "state", "1p.json");
  process.env.WORKSPACE_BASE_PATH = join(tmp, "workspace-base");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(process.env.PLAYER_ONE_HOME, { recursive: true });
  clearConfigCache();
  closeSessionsDb();
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "1p.db"));
  bootTarget();
});

afterEach(() => {
  closeSessionsDb();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  clearConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("Backups page fresh check with Arc's onboarding welcome chat", () => {
  it("exempts a runner-written untouched greeting with pre-kickoff context and reply-time context", async () => {
    const { transcriptText } = await seedRealUntouchedWelcomeChat("tgt-welcome-real");
    // Confirm the real runner entries are present, with Sidekick and inbound context before kickoff.
    const sidekickIdx = transcriptText.indexOf('"sidekick-mode-changed"');
    const inboundIdx = transcriptText.indexOf('"player-one.inbound_context"');
    const kickoffIdx = transcriptText.indexOf('"onboarding-kickoff"');
    expect(sidekickIdx).toBeGreaterThan(-1);
    expect(inboundIdx).toBeGreaterThan(-1);
    expect(kickoffIdx).toBeGreaterThan(sidekickIdx);
    expect(kickoffIdx).toBeGreaterThan(inboundIdx);
    expect(transcriptText).toContain('"player-one.reply_time_context"');
    // An unanswered open card shown by the greeting stays untouched until answered or edited.
    insertUiCard({ uiId: "card-open", sessionKey: ONBOARDING_SESSION_KEY, state: "open", round: 1 });

    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(true);
    expect(await checkFresh(realChatFreshSources(), at)).toEqual({
      fresh: true,
      checkedAt: "2026-10-01T12:00:00.000Z",
    });
  });

  it("exempts a retried greeting written by the runner after an earlier failed attempt", async () => {
    const { transcriptText } = await seedRealUntouchedWelcomeChat("tgt-welcome-retried", { retried: true });
    expect(transcriptText).toContain('"player-one:prompt-error"');
    expect(transcriptText).toContain('"attempt":2');

    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(true);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(true);
  });

  it("exempts a queued onboarding kickoff before the first turn writes to the transcript", async () => {
    const sessionId = "tgt-welcome-queued";
    const transcriptPath = resolveSessionTranscriptPath(sessionId, "main");
    initTranscriptHeader(transcriptPath, sessionId);
    await registerSeededChat({ sessionKey: ONBOARDING_SESSION_KEY, sessionId, title: "Welcome" });
    insertQueueRow({
      deliveryId: "del-kickoff-1",
      sessionKey: ONBOARDING_SESSION_KEY,
      inputKind: "system",
      payload: { input: { kind: "system", type: ONBOARDING_KICKOFF_TYPE, text: "Kickoff" } },
    });

    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(true);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(true);
  });

  it("counts the welcome chat on the page once typed in, while leaving the agent path unchanged", async () => {
    const { transcriptPath } = await seedRealUntouchedWelcomeChat("tgt-welcome-typed");
    const manager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    manager.appendMessage({ role: "user", content: "Call me Alex.", timestamp: NOW_MS + 10_000 });
    flushSessionManagerWithoutAssistant(manager);

    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect(findings(await checkFresh(realChatFreshSources(), at))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Welcome"] },
    ]);

    // The way through the chat (`allowSetupTraces: true`) is untouched, both when
    // asked from the welcome chat itself and when asked from another chat.
    const fromWelcomeTraces: FreshCheckOwnTraces = {
      chatSessionKey: ONBOARDING_SESSION_KEY,
      allowSetupTraces: true,
    };
    const fromOtherChatTraces: FreshCheckOwnTraces = {
      chatSessionKey: "agent:main:webchat:move-chat",
      allowSetupTraces: true,
    };
    expect((await checkFresh(realChatFreshSources(), at, fromWelcomeTraces)).fresh).toBe(true);
    expect((await checkFresh(realChatFreshSources(), at, fromOtherChatTraces)).fresh).toBe(true);
  });

  it("counts image-only replies, mid-turn messages, and queued user inputs as written", async () => {
    const { transcriptPath, transcriptText } = await seedRealUntouchedWelcomeChat("tgt-welcome-inputs");

    // 1. Image-only user message.
    const imgManager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    imgManager.appendMessage({
      role: "user",
      content: [{ type: "image", data: "abc", mimeType: "image/png" }],
      timestamp: NOW_MS + 10_000,
    });
    flushSessionManagerWithoutAssistant(imgManager);
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 2. Mid-turn user message persisted through `appendCustomMessageEntry` (`player-one.mid_turn_message`).
    writeFileSync(transcriptPath, transcriptText, "utf-8");
    const midTurnManager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    midTurnManager.appendCustomMessageEntry(MID_TURN_MESSAGE_CUSTOM_TYPE, "Hold on", false, {
      source: "user",
      displayText: "Hold on",
    });
    flushSessionManagerWithoutAssistant(midTurnManager);
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 3. Queued user input waiting in `session_input_queue` before transcript append.
    writeFileSync(transcriptPath, transcriptText, "utf-8");
    insertQueueRow({
      deliveryId: "del-user-1",
      sessionKey: ONBOARDING_SESSION_KEY,
      inputKind: "user",
      payload: { input: { kind: "user", text: "Wait" } },
    });
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);
  });

  it("counts a card answer, edited card, or answered question/approval as written", async () => {
    const { transcriptPath, transcriptText } = await seedRealUntouchedWelcomeChat("tgt-welcome-card");

    // 1. Card answer stamped by `guardSessionManager` (`uiResponse` on persisted user row).
    const cardManager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
      uiResponse: { uiId: "card-1", round: 1, revision: 1, action: "submit" },
    });
    cardManager.appendMessage({ role: "user", content: "Selected: Personal", timestamp: NOW_MS + 10_000 });
    flushSessionManagerWithoutAssistant(cardManager);
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 2. Answered question/approval stored as a user-driven system entry (`operator-request`).
    writeFileSync(transcriptPath, transcriptText, "utf-8");
    const opManager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    opManager.appendMessage(
      buildSystemEntryMessage({
        type: "operator-request",
        text: "Operator answered.",
        severity: "info",
        now: NOW_MS + 10_000,
      }),
    );
    flushSessionManagerWithoutAssistant(opManager);
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 3. Card state transitioned to pending in `ui_instances` before transcript append.
    writeFileSync(transcriptPath, transcriptText, "utf-8");
    insertUiCard({ uiId: "card-pending", sessionKey: ONBOARDING_SESSION_KEY, state: "pending", round: 1 });
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 4. Draft typed into an open card in `ui_card_edits`.
    const db = getPlayerOneDb();
    db.prepare("UPDATE ui_instances SET state = 'open' WHERE ui_id = 'card-pending'").run();
    db.exec(UI_CARD_EDITS_DDL);
    db.prepare(
      `INSERT INTO ui_card_edits (ui_id, round, revision, values_json, seen_json, noted_json, updated_at)
       VALUES ('card-pending', 1, 1, '{"name":"Alex"}', NULL, '[]', ?)`,
    ).run(NOW);
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);
  });

  it("counts a merged or imported chat under the onboarding key (`importedAt`)", async () => {
    const sourceTranscript = join(tmp, "imported-welcome.jsonl");
    await writeRealGreetingTranscript({
      transcriptPath: sourceTranscript,
      sessionId: "src-imported-welcome",
    });

    await restoreChatSession({
      agentId: "main",
      sessionKey: ONBOARDING_SESSION_KEY,
      sessionId: "src-imported-welcome",
      sourceTranscriptPath: sourceTranscript,
      projectId: DEFAULT_PROJECT_ID,
      title: "Imported welcome",
      titleSource: "system",
    });

    const entry = SessionStore.get(sessionStorePathForAgent("main"), ONBOARDING_SESSION_KEY);
    expect(entry?.importedAt).toBeTypeOf("number");
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect(findings(await checkFresh(realChatFreshSources(), at))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Imported welcome"] },
    ]);
  });

  it("still refuses when another chat exists beside an untouched welcome chat", async () => {
    await seedRealUntouchedWelcomeChat("tgt-welcome-beside");
    const otherId = "tgt-other-chat";
    const otherPath = resolveSessionTranscriptPath(otherId, "main");
    initTranscriptHeader(otherPath, otherId);
    const otherManager = guardSessionManager(SessionManager.open(otherPath), {
      sessionKey: "agent:main:webchat:other-work",
    });
    otherManager.appendMessage({ role: "user", content: "Some work", timestamp: NOW_MS });
    flushSessionManagerWithoutAssistant(otherManager);
    await registerSeededChat({
      sessionKey: "agent:main:webchat:other-work",
      sessionId: otherId,
      title: "Other chat",
    });

    expect(findings(await checkFresh(realChatFreshSources(), at))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Other chat"] },
    ]);
  });

  it("counts a foreign chat under the onboarding key and fails closed when unreadable or missing store", async () => {
    // 1. Plain user message without onboarding kickoff.
    const foreignId = "tgt-foreign-onboarding";
    const foreignPath = resolveSessionTranscriptPath(foreignId, "main");
    initTranscriptHeader(foreignPath, foreignId);
    const foreignManager = guardSessionManager(SessionManager.open(foreignPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    foreignManager.appendMessage({ role: "user", content: "Started without kickoff", timestamp: NOW_MS });
    flushSessionManagerWithoutAssistant(foreignManager);
    await registerSeededChat({
      sessionKey: ONBOARDING_SESSION_KEY,
      sessionId: foreignId,
      title: "Somebody else's chat",
    });
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect(findings(await checkFresh(realChatFreshSources(), at))).toEqual([
      { area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Somebody else's chat"] },
    ]);

    // 2. Corrupt JSONL transcript fails closed.
    const { transcriptPath } = await seedRealUntouchedWelcomeChat("tgt-corrupt");
    writeFileSync(transcriptPath, "{not valid json\n", "utf-8");
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 3. Mismatched generation between `session_index` and `sessions.db` fails closed.
    const mismatchId = "tgt-idx-id";
    await writeRealGreetingTranscript({
      transcriptPath: resolveSessionTranscriptPath(mismatchId, "main"),
      sessionId: mismatchId,
    });
    await registerSeededChat({
      sessionKey: ONBOARDING_SESSION_KEY,
      sessionId: mismatchId,
      storeSessionId: "tgt-other-store-id",
      title: "Welcome",
    });
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);

    // 4. Missing `sessions.db` row fails closed (cannot verify `importedAt` or generation).
    await SessionStore.delete(sessionStorePathForAgent("main"), [ONBOARDING_SESSION_KEY]);
    await registerSeededChat({
      sessionKey: ONBOARDING_SESSION_KEY,
      sessionId: mismatchId,
      skipStoreEntry: true,
      title: "Welcome",
    });
    expect(isUntouchedArcWelcomeChat(ONBOARDING_SESSION_KEY)).toBe(false);
    expect((await checkFresh(realChatFreshSources(), at)).fresh).toBe(false);
  });
});

describe("Backups page full restore when a live welcome chat collides with the backup", () => {
  const checks = () => ({
    freshSources: realChatFreshSources(),
    runtimeVersion: VERSION,
    oldestMigrationRelease: null,
  });

  it("keeps the live welcome chat under defaultCollision: 'overwrite' and names it as not restored", async () => {
    const { transcriptPath: liveTranscriptPath, transcriptText: liveTranscriptText } =
      await seedRealUntouchedWelcomeChat("tgt-welcome-live");

    const rec = createImportRecord("operator");
    await stageFullBackup(rec.id, {
      chats: [
        { sessionKey: ONBOARDING_SESSION_KEY, sessionId: "src-welcome-old", title: "Old Arc welcome" },
        { sessionKey: "agent:main:webchat:old-work", sessionId: "src-old-work", title: "Old work" },
      ],
    });

    startPreview(rec.id, checks());
    await settledBackgroundWork(rec.id);
    const previewStatus = await buildImportStatusResponse(getImport(rec.id)!);
    expect(getImport(rec.id)?.status).toBe("previewed");
    expect(previewStatus.preview?.blockers).toEqual([]);

    // The page sends `defaultCollision: "overwrite"`; the planner still keeps the colliding welcome chat.
    const planned = planImportV7WithOperations(rec.id, FULL_RESTORE_PAGE_RESOLUTION);
    expect(planned.operations.find((op) => op.sourceKey === `chat:${ONBOARDING_SESSION_KEY}`)?.operation).toBe("keep");
    expect(planned.operations.find((op) => op.sourceKey === "chat:agent:main:webchat:old-work")?.operation).toBe(
      "create",
    );

    await startApply(
      rec.id,
      { resolution: FULL_RESTORE_PAGE_RESOLUTION, planDigest: planned.response.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), now: at, checks: checks() },
    );
    await settledBackgroundWork(rec.id);

    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("awaiting_restart");
    // Live untouched welcome chat stayed in place, untouched.
    expect(getChat(ONBOARDING_SESSION_KEY)?.sessionId).toBe("tgt-welcome-live");
    expect(existsSync(liveTranscriptPath)).toBe(true);
    expect(readFileSync(liveTranscriptPath, "utf-8")).toBe(liveTranscriptText);
    // Other backup chats came across cleanly.
    expect(getChat("agent:main:webchat:old-work")?.title).toBe("Old work");
    // The finished summary names the colliding welcome chat for the page's
    // "Not restored, because this Arc already has a chat in its place" line.
    expect(readRestoreState(getImport(rec.id)!).notRestored?.collidingChats).toEqual({
      names: ["Old Arc welcome"],
      total: 1,
    });
  });

  it("refuses apply when the person writes in the welcome chat between preview and apply", async () => {
    const { transcriptPath } = await seedRealUntouchedWelcomeChat("tgt-welcome-toctou");

    const rec = createImportRecord("operator");
    await stageFullBackup(rec.id, {
      chats: [{ sessionKey: ONBOARDING_SESSION_KEY, sessionId: "src-welcome-toctou", title: "Old Arc welcome" }],
    });

    startPreview(rec.id, checks());
    await settledBackgroundWork(rec.id);
    const plan = planImportV7(rec.id, FULL_RESTORE_PAGE_RESOLUTION);

    // Person types in the welcome chat after preview/plan and before apply.
    const manager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: ONBOARDING_SESSION_KEY,
    });
    manager.appendMessage({ role: "user", content: "Actually, keep this chat", timestamp: NOW_MS + 15_000 });
    flushSessionManagerWithoutAssistant(manager);

    const applyError = await startApply(
      rec.id,
      { resolution: FULL_RESTORE_PAGE_RESOLUTION, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), now: at, checks: checks() },
    ).catch((caught: unknown) => caught);
    expect(applyError).toBeInstanceOf(RestoreRequestError);
    expect((applyError as RestoreRequestError).code).toBe("not_fresh");
    expect(getChat(ONBOARDING_SESSION_KEY)?.sessionId).toBe("tgt-welcome-toctou");
  });
});
