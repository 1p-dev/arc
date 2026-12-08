import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { resolvePlayerOneConfigHome } from "../canon/paths.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import { AgentImportRefusal, planWithLiveDependencies } from "./agent-tools/import-plan-run.js";
import { createImportApplyTool, createImportPlanTool } from "./agent-tools/import-tools.js";
import { getApplier } from "./apply.js";
import { listAudit } from "./audit.js";
import type { FreshCheckSources } from "./fresh-check.js";
import type { ImportResolutionV7 } from "./full-contracts.js";
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { applyImport } from "./import-run.js";
import { createImportRecord, importExtractDir, importStagingDir, onPartUploaded } from "./import-staging.js";
import { forgetImportUnlock, isImportUnlocked, unlockImport } from "./import-unlock.js";
import { installBackupJobNoticeDeliver, resetBackupJobNoticeCacheForTests } from "./job-notice.js";
import { flowArchiveSegment } from "./pack.js";
import { BackupPassphrase, createAgeEncryptStream } from "./part-encryption.js";
import { getImport, setImportStartedBySessionKeyIfUnset, updateImportStatus } from "./registry.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { configureScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";
import { createBackupStatusTool } from "./status-tool.js";
import { ZipPartWriter } from "./zip-stream.js";

const NOW = Date.now();
const PASSPHRASE = "apply error canary passphrase 42"; // secret-scan-ok: test passphrase

let tmp: string;
let savedEnv: Record<string, string | undefined>;
let jobs: Map<string, PortableScheduledTask>;
let delivered: DeliverSessionInputParams[];
let unlockIds: string[];

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function worldInUse(): Partial<FreshCheckSources> {
  return {
    listCandidates: async (type) => (type === "chat" ? [{ id: "existing-chat", name: "Existing" }] : []),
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

interface FixtureOptions {
  workspaces?: Array<{ id: string; name: string; agentId?: string | null; deps?: string[] }>;
  tasks?: Array<{ id: string; name: string; deps?: string[] }>;
  chats?: Array<{ sessionKey: string; name: string; agentId?: string; deps?: string[] }>;
  encrypted?: boolean;
  startedBySessionKey?: string;
}

const EXPORT_ID = "expexcept1";

async function stageAndPreview(options: FixtureOptions): Promise<string> {
  const rec = createImportRecord("operator", { exportId: EXPORT_ID, encrypted: options.encrypted === true });
  if (options.startedBySessionKey) {
    setImportStartedBySessionKeyIfUnset(rec.id, options.startedBySessionKey);
  }
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];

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
    entities.push({
      type: "workspace",
      id: ws.id,
      name: ws.name,
      path,
      sha256: sha(meta),
      bytes: meta.length,
      deps: ws.deps ?? [],
      partNumber: 1,
    });
  }

  for (const task of options.tasks ?? []) {
    const body = JSON.stringify({
      job: { id: task.id, name: task.name, enabled: true, agentId: "main" },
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
    const transcriptPath = `chats/${segment}/transcript.jsonl`;
    const transcript = `${JSON.stringify({ type: "session", version: 3, id: `sess-${segment}`, timestamp: "2026-09-30T09:00:00.000Z" })}\n`;
    const chatPath = `chats/${segment}/chat.json`;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId: `sess-${segment}`,
      agentId: chat.agentId ?? "main",
      projectId: DEFAULT_PROJECT_ID,
      title: chat.name,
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
      deps: chat.deps ?? [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  const manifest = {
    schemaVersion: 6,
    exportId: EXPORT_ID,
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: "2026-09-30T09:00:00.000Z",
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [],
    memberships: [],
    globalLinks: [],
    foldSourceConnections: [],
    entities,
    parts: [],
  };

  const writer = new ZipPartWriter({
    outDir: importStagingDir(rec.id),
    exportId: EXPORT_ID,
    ...(options.encrypted
      ? {
          encryption: {
            createEncryptStream: () => createAgeEncryptStream(BackupPassphrase.from(PASSPHRASE), { logN: 10 }),
          },
        }
      : {}),
  });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(rec.id, part.path, part.filename);

  if (options.encrypted) {
    unlockIds.push(rec.id);
    const unlocked = await unlockImport({ importId: rec.id, passphrase: PASSPHRASE, actor: "operator" });
    expect(unlocked).toEqual({ ok: true });
  }

  startPreview(rec.id, { freshSources: worldInUse(), runtimeVersion: VERSION, oldestMigrationRelease: null });
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");
  return rec.id;
}

function parseToolResult(res: { content?: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const text = res.content?.find((part) => part.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-except-err-"));
  savedEnv = { PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR, PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(resolvePlayerOneConfigHome(), { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
  jobs = new Map();
  delivered = [];
  unlockIds = [];
  resetBackupJobNoticeCacheForTests();
  installBackupJobNoticeDeliver(async (params) => {
    delivered.push(params);
  });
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
  for (const id of unlockIds) {
    forgetImportUnlock(id);
  }
  installBackupJobNoticeDeliver(undefined);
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
  rmSync(tmp, { recursive: true, force: true });
});

describe("T-1207 backup apply except leave-outs and real apply errors", () => {
  it("refuses at import_plan when an excepted workspace is needed by a kept item, naming both, and succeeds when both are left out", async () => {
    const id = await stageAndPreview({
      workspaces: [
        { id: "ws-needed", name: "Shared Workspace" },
        { id: "ws-keep", name: "Kept Workspace" },
      ],
      tasks: [
        { id: "task-dep", name: "Uses Shared", deps: ["workspace:ws-needed"] },
        { id: "task-ok", name: "Standalone" },
      ],
    });

    let caught: unknown;
    try {
      await planWithLiveDependencies(id, { except: ["workspace:ws-needed"] }, { freshSources: worldInUse() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentImportRefusal);
    expect((caught as AgentImportRefusal).code).toBe("invalid_choice");
    expect((caught as Error).message).toContain("workspace:ws-needed");
    expect((caught as Error).message).toContain("scheduledTask:task-dep");
    expect((caught as Error).message).toContain("leave those out too, or keep it.");

    // Leaving out the dependent item too plans cleanly, drops both from counts, and names both on the card.
    const planTool = createImportPlanTool({}, { freshSources: worldInUse() });
    const applyTool = createImportApplyTool(
      { agentId: "main", sessionKey: "agent:main:main", platformVersion: VERSION },
      { freshSources: worldInUse() },
    );
    const planRes = parseToolResult(
      (await planTool.execute("plan-1", {
        importId: id,
        except: ["workspace:ws-needed", "scheduledTask:task-dep"],
      })) as never,
    );
    expect((planRes.counts as { create: number }).create).toBe(2);
    expect(planRes.leftOutByKind).toEqual({ scheduledTask: 1, workspace: 1 });
    expect(planRes.leftOutSummary).toBe("Leaves out 1 scheduled task and 1 workspace.");

    const cardRes = parseToolResult(
      (await applyTool.execute("card-1", {
        importId: id,
        except: ["workspace:ws-needed", "scheduledTask:task-dep"],
      })) as never,
    );
    expect(cardRes.status).toBe("needs_confirmation");
    expect((cardRes.card as { summary: string }).summary).toContain("Leaves out 1 scheduled task and 1 workspace.");
  });

  it("applies cleanly when a missing_dep item is left out via except (1a)", async () => {
    const id = await stageAndPreview({
      workspaces: [
        { id: "ws-missing", name: "Dev Fake", agentId: "missing-agent", deps: ["agent:missing-agent"] },
        { id: "ws-good", name: "Good Workspace" },
      ],
      tasks: [{ id: "task-good", name: "Good Task" }],
    });

    const planned = await planWithLiveDependencies(
      id,
      { except: ["workspace:ws-missing"] },
      { freshSources: worldInUse() },
    );
    expect(planned.plan.warnings).toEqual([]);
    expect(planned.plan.counts.create).toBe(2);

    await startApply(id, { resolution: planned.resolution, planDigest: planned.plan.planDigest });
    await settledBackgroundWork(id);

    const rec = getImport(id)!;
    expect(rec.status, rec.error ?? "").toBe("applied");
    expect(jobs.has("task-good")).toBe(true);
    expect(getApplier("workspace").exists("ws-good")).toBe(true);
    expect(getApplier("workspace").exists("ws-missing")).toBe(false);
  });

  it("applies cleanly when a missing_dep helper chat is left out via exceptKinds: ['helper'] (1a)", async () => {
    const USER = "agent:main:aa:user-keep";
    const MISSING_HELPER = "agent:missing-agent:subagent:helper-drop";
    const id = await stageAndPreview({
      tasks: [{ id: "task-keep", name: "Kept Task" }],
      chats: [
        { sessionKey: USER, name: "User chat", agentId: "main", deps: [`chat:${MISSING_HELPER}`] },
        {
          sessionKey: MISSING_HELPER,
          name: "Missing-agent helper",
          agentId: "missing-agent",
          deps: ["agent:missing-agent"],
        },
      ],
    });

    const planned = await planWithLiveDependencies(id, { exceptKinds: ["helper"] }, { freshSources: worldInUse() });
    expect(planned.plan.warnings).toEqual([]);
    expect(planned.plan.counts.create).toBe(2);
    expect(planned.plan.excludedChatKinds).toEqual({ helper: 1 });

    await startApply(id, { resolution: planned.resolution, planDigest: planned.plan.planDigest });
    await settledBackgroundWork(id);

    const rec = getImport(id)!;
    expect(rec.status, rec.error ?? "").toBe("applied");
    expect(jobs.has("task-keep")).toBe(true);
    expect(getApplier("chat").exists(USER)).toBe(true);
    expect(getApplier("chat").exists(MISSING_HELPER)).toBe(false);
  });

  it("keeps a parent chat while leaving out an explicitly excepted child chat in plan, counts, card and apply (1b)", async () => {
    const PARENT = "agent:main:aa:parent-chat";
    const CHILD = "agent:main:subagent:child-chat";
    const id = await stageAndPreview({
      chats: [
        { sessionKey: PARENT, name: "Parent chat", deps: [`chat:${CHILD}`] },
        { sessionKey: CHILD, name: "Child chat" },
      ],
    });

    const planned = await planWithLiveDependencies(id, { except: [`chat:${CHILD}`] }, { freshSources: worldInUse() });
    expect(planned.plan.warnings).toEqual([]);
    expect(planned.plan.counts.create).toBe(1);
    expect(planned.leftOutByKind).toEqual({ chat: 1 });

    const applyTool = createImportApplyTool(
      { agentId: "main", sessionKey: "agent:main:main", platformVersion: VERSION },
      { freshSources: worldInUse() },
    );
    const cardRes = parseToolResult(
      (await applyTool.execute("card-chat", { importId: id, except: [`chat:${CHILD}`] })) as never,
    );
    expect((cardRes.card as { summary: string }).summary).toContain("Leaves out 1 chat.");

    await startApply(id, { resolution: planned.resolution, planDigest: planned.plan.planDigest });
    await settledBackgroundWork(id);

    const rec = getImport(id)!;
    expect(rec.status, rec.error ?? "").toBe("applied");
    expect(getApplier("chat").exists(PARENT)).toBe(true);
    expect(getApplier("chat").exists(CHILD)).toBe(false);
  });

  it("still aborts apply when a kept missing_dep item is included with missingDeps: abort (1a)", async () => {
    const id = await stageAndPreview({
      workspaces: [{ id: "ws-missing", name: "Broken", agentId: "missing-agent", deps: ["agent:missing-agent"] }],
    });

    await expect(
      applyImport(id, {
        perEntity: { "workspace:ws-missing": "skip" },
        missingDeps: "abort",
        selectedEntityKeys: ["workspace:ws-missing"],
      }),
    ).rejects.toThrow("missing dependencies: workspace:ws-missing");
  });

  it("records real error on row, backup_status and end notice with no passphrase_required when background apply throws before apply (2)", async () => {
    const id = await stageAndPreview({
      tasks: [{ id: "task-enc", name: "Encrypted Task" }],
      encrypted: true,
      startedBySessionKey: "agent:main:main",
    });

    const resolution: ImportResolutionV7 = {
      defaultCollision: "skip",
      missingDeps: "abort",
      selection: { mode: "all", except: [] },
    };
    const plan = planImportV7(id, resolution);

    // Force a failure BEFORE `applyImport` marks `applying` or opens the encrypted archive:
    // tampering the extracted primary file causes `validateStagedExport` (import-run.ts:609) to throw.
    const taskPath = join(importExtractDir(id), `scheduledTasks/${flowArchiveSegment("task-enc")}/task.json`);
    writeFileSync(taskPath, '{"tampered":true}', "utf-8");

    await startApply(id, { resolution, planDigest: plan.planDigest, startedBySessionKey: "agent:main:main" });
    await settledBackgroundWork(id);

    const rec = getImport(id)!;
    expect(rec.status).toBe("failed");
    expect(rec.error).toContain("the backup changed after its preview");
    expect(listAudit(10, 0, { action: "import.failed", targetId: id })).toHaveLength(1);
    // Nothing was read from the encrypted parts for apply, so unlock stays held.
    expect(isImportUnlocked(id)).toBe(true);

    // restore-state prefers the real failure and never reports passphrase_required.
    const stateResp = await buildImportStatusResponse(rec);
    expect(stateResp.status).toBe("failed");
    expect(stateResp.error).toContain("the backup changed after its preview");
    expect(stateResp.errorCode).toBeUndefined();

    // backup_status surfaces the real error first, with no passphrase_required / locked text.
    const statusTool = createBackupStatusTool();
    const statusOut = parseToolResult((await statusTool.execute("st-1", { importId: id })) as never);
    const imp = (statusOut.imports as Array<Record<string, unknown>>)[0];
    expect(imp.status).toBe("failed");
    expect(imp.error).toContain("the backup changed after its preview");
    expect(imp.errorCode).toBeNull();
    expect(String(imp.progress)).toContain("the backup changed after its preview");
    expect(String(imp.progress)).not.toMatch(/passphrase|locked/i);

    // End notice delivers the real error with no passphrase / locked wording.
    expect(delivered).toHaveLength(1);
    const input = delivered[0].input;
    expect(input.kind).toBe("system");
    if (input.kind === "system") {
      expect((input.data as Record<string, unknown>).outcome).toBe("failed");
      expect(String((input.data as Record<string, unknown>).error)).toContain("the backup changed after its preview");
      expect(input.text).toContain("the backup changed after its preview");
      expect(input.text).not.toMatch(/passphrase|locked/i);
    }
  });

  it("prefers row error over derived passphrase_required in restore-state and backup_status even when status still reads parts (2)", async () => {
    const id = await stageAndPreview({
      tasks: [{ id: "task-err", name: "Task" }],
      encrypted: true,
    });
    // Simulate a locked encrypted import (passphrase forgotten) that already has a recorded row error.
    forgetImportUnlock(id);
    updateImportStatus(id, "previewed", { error: "real pre-apply failure" });

    const rec = getImport(id)!;
    const stateResp = await buildImportStatusResponse(rec);
    expect(stateResp.error).toBe("real pre-apply failure");
    expect(stateResp.errorCode).toBeUndefined();
    expect(stateResp.unlockedBefore).toBeUndefined();

    const statusTool = createBackupStatusTool();
    const statusOut = parseToolResult((await statusTool.execute("st-2", { importId: id })) as never);
    const imp = (statusOut.imports as Array<Record<string, unknown>>)[0];
    expect(imp.error).toBe("real pre-apply failure");
    expect(imp.errorCode).toBeNull();
    expect(String(imp.progress)).toContain("real pre-apply failure");
    expect(String(imp.progress)).not.toMatch(/passphrase|locked/i);
  });

  it("refuses combining select and except in import_plan", async () => {
    const id = await stageAndPreview({
      tasks: [{ id: "task-1", name: "Task 1" }],
    });
    await expect(
      planWithLiveDependencies(
        id,
        { select: ["scheduledTask:task-1"], except: ["scheduledTask:task-1"] },
        { freshSources: worldInUse() },
      ),
    ).rejects.toMatchObject({ code: "invalid_choice" });
  });
});
