/**
 * The silent update channel: `<shipped updates dir>/{system,agent}/*.md` notes
 * delivered to agents on their first turn through the prompt builder, with the
 * orchestration store's `applied_updates` table as the record of what was
 * delivered (it survives redeploys that restore the source files). Moved
 * verbatim from the plugin by plugin-migration chunk 23; the plugin's boot
 * still calls `initUpdates` through the `update-gate` seam.
 */
/**
 * Updates system -- scans plugin/updates/{system,agent}/ for new .md files
 * and delivers them to agents via before_prompt_build injection.
 *
 * - System updates: delivered to the main agent on first turn.
 * - Agent updates: delivered to every agent on first turn.
 * - Emergency updates (filename contains "emergency"): run first.
 * - Otherwise sorted by filename (version order, oldest first).
 * - Completed updates are moved to a completed/ subfolder with a
 *   timestamp prefix so filenames never collide.
 * - The DB (applied_updates table) is the source of truth for which
 *   updates have already been delivered. This survives plugin redeploys
 *   where the completed/ folder gets overwritten.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";

// ── Types ────────────────────────────────────────────────────────────

export type UpdateType = "system" | "agent";

export type PendingUpdate = {
  type: UpdateType;
  filename: string;
  filePath: string;
  content: string;
  isEmergency: boolean;
};

// ── Module state ─────────────────────────────────────────────────────

type UpdatesLogger = { info: (...args: any[]) => void; warn: (...args: any[]) => void };

type AgentUpdatesState = {
  /** System updates waiting to be delivered to main agent. */
  pendingSystemUpdates: PendingUpdate[];
  /** Agent updates waiting to be delivered. Keyed by agentId -> updates[]. */
  pendingAgentUpdates: Map<string, PendingUpdate[]>;
  logger: UpdatesLogger;
  /** The directory `initUpdates` scanned; completion moves files beneath it. */
  updatesDir: string | null;
};

/**
 * One state per process, not per module graph: the boot scan fills the queues
 * from one graph and the first-turn consumer drains them from another, and two
 * module-scoped queues would deliver nothing. Proven by
 * `agent-updates.plugin-graph-singleton.test.ts`.
 */
const AGENT_UPDATES_STATE_KEY: unique symbol = Symbol.for(
  "player-one.update-gate.agent-updates",
) as unknown as typeof AGENT_UPDATES_STATE_KEY;

const state = resolveGlobalSingleton<AgentUpdatesState>(AGENT_UPDATES_STATE_KEY, () => ({
  pendingSystemUpdates: [],
  pendingAgentUpdates: new Map<string, PendingUpdate[]>(),
  logger: console,
  updatesDir: null,
}));

const pendingAgentUpdates = state.pendingAgentUpdates;

// ── Path resolution ──────────────────────────────────────────────────

/** The directory name the plugin ships the silent update channel under. */
export const AGENT_UPDATES_DIRNAME = "updates";

/**
 * Where the shipped `updates/{system,agent}` trees sit for this installation:
 * the canon's three-layout answer (source checkout, image, bare metal), never a
 * walk up from this module's own location, which points at a directory no
 * tenant has once the module lives in the runtime.
 */
function defaultUpdatesDir(): string {
  return resolvePlayerOneBundledContentDir(AGENT_UPDATES_DIRNAME);
}

function updatesDir(): string {
  return state.updatesDir ?? defaultUpdatesDir();
}

function typeDir(type: UpdateType): string {
  return path.join(updatesDir(), type);
}

function completedDir(type: UpdateType): string {
  return path.join(typeDir(type), "completed");
}

// ── DB helpers ───────────────────────────────────────────────────────

function isApplied(filename: string, type: UpdateType, agentId: string): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT 1 FROM applied_updates WHERE filename = ? AND type = ? AND agentId = ?")
    .get(filename, type, agentId);
  return !!row;
}

function recordApplied(filename: string, type: UpdateType, agentId: string): void {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO applied_updates (filename, type, agentId, appliedAt) VALUES (?, ?, ?, ?)").run(
    filename,
    type,
    agentId,
    new Date().toISOString(),
  );
}

// ── Scanning ─────────────────────────────────────────────────────────

async function scanDir(type: UpdateType): Promise<PendingUpdate[]> {
  const dir = typeDir(type);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }

  const updates: PendingUpdate[] = [];
  for (const filename of entries) {
    if (!filename.endsWith(".md")) {
      continue;
    }
    const filePath = path.join(dir, filename);
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      continue;
    }

    const content = await fs.readFile(filePath, "utf-8");
    updates.push({
      type,
      filename,
      filePath,
      content,
      isEmergency: filename.toLowerCase().includes("emergency"),
    });
  }

  return sortUpdates(updates);
}

// ── Sorting ──────────────────────────────────────────────────────────

/**
 * Sort updates: emergency first, then by filename (lexicographic, which
 * gives correct order for version-prefixed filenames like 0.1.0-fix.md).
 */
function sortUpdates(updates: PendingUpdate[]): PendingUpdate[] {
  return updates.toSorted((a, b) => {
    if (a.isEmergency && !b.isEmergency) {
      return -1;
    }
    if (!a.isEmergency && b.isEmergency) {
      return 1;
    }
    return a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: "base" });
  });
}

// ── Completion (move to completed/) ──────────────────────────────────

async function moveToCompleted(update: PendingUpdate): Promise<void> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destFilename = `${timestamp}_${update.filename}`;
  const destPath = path.join(completedDir(update.type), destFilename);

  try {
    await fs.mkdir(completedDir(update.type), { recursive: true });
    await fs.rename(update.filePath, destPath);
    state.logger.info(`[updates] completed: ${update.type}/${update.filename} -> completed/${destFilename}`);
  } catch (err) {
    // File may already be moved (race) or missing after redeploy -- not critical
    state.logger.warn(`[updates] failed to move ${update.filePath} to completed: ${textFromUnknown(err)}`);
  }
}

// ── Public API ───────────────────────────────────────────────────────

/**
 * Scan for pending updates and prepare them for delivery.
 * Call once at plugin startup, after core agents are provisioned.
 *
 * Filters out updates already recorded in the DB, so redeploys that
 * restore update files to the source directories are harmless.
 */
export async function initUpdates(
  agentIds: string[],
  log?: UpdatesLogger,
  updatesRoot: string = defaultUpdatesDir(),
): Promise<void> {
  if (log) {
    state.logger = log;
  }
  state.updatesDir = updatesRoot;
  // No boot mkdir (ruling R7, 2026-08-30): nothing ships an updates tree, so
  // the old ensureDirs only fabricated empty {system,agent}/completed
  // directories under the resolved bundled-plugin dir on every boot, a path
  // that is not this module's to write on an image. A missing tree scans as
  // nothing pending; completion still creates completed/ when it moves a note.

  const allSystemUpdates = await scanDir("system");
  const allAgentUpdates = await scanDir("agent");

  // Filter system updates: only those not yet applied to "main"
  // (system updates target main agent only, so we check against "main")
  const mainAgentId = "main";
  state.pendingSystemUpdates = allSystemUpdates.filter((u) => !isApplied(u.filename, "system", mainAgentId));

  // Filter agent updates per-agent: each agent only gets updates it hasn't received yet
  pendingAgentUpdates.clear();
  for (const agentId of agentIds) {
    const pending = allAgentUpdates.filter((u) => !isApplied(u.filename, "agent", agentId));
    if (pending.length > 0) {
      pendingAgentUpdates.set(agentId, pending);
    }
  }

  const systemCount = state.pendingSystemUpdates.length;
  const agentCount = allAgentUpdates.length;
  const skippedSystem = allSystemUpdates.length - systemCount;
  const totalPending = systemCount + agentCount;

  if (totalPending > 0 || skippedSystem > 0) {
    state.logger.info(
      `[updates] found ${systemCount} system + ${agentCount} agent update(s) for ${agentIds.length} agent(s)` +
        (skippedSystem > 0 ? ` (${skippedSystem} system already applied)` : ""),
    );
    for (const u of state.pendingSystemUpdates) {
      state.logger.info(`[updates]   system: ${u.filename}${u.isEmergency ? " [EMERGENCY]" : ""}`);
    }
    for (const u of allAgentUpdates) {
      state.logger.info(`[updates]   agent: ${u.filename}${u.isEmergency ? " [EMERGENCY]" : ""}`);
    }
  }
}

/**
 * Build the update injection text for a given agent's first turn.
 * Returns undefined if there are no pending updates for this agent.
 * Records delivery in the DB and moves completed files.
 */
export async function consumeUpdatesForAgent(agentId: string, isMainAgent: boolean): Promise<string | undefined> {
  const sections: string[] = [];

  // System updates -- only for main agent
  if (isMainAgent && state.pendingSystemUpdates.length > 0) {
    const updates = state.pendingSystemUpdates.splice(0);
    sections.push("# System Updates\n");
    sections.push("The following system updates require your attention. Process each one in order.\n");
    for (const update of updates) {
      sections.push(`## ${update.filename}${update.isEmergency ? " [EMERGENCY]" : ""}\n`);
      sections.push(update.content);
      sections.push("");
      recordApplied(update.filename, "system", agentId);
      await moveToCompleted(update);
    }
  }

  // Agent updates -- for all agents
  const agentQueue = pendingAgentUpdates.get(agentId);
  if (agentQueue && agentQueue.length > 0) {
    const updates = agentQueue.splice(0);
    pendingAgentUpdates.delete(agentId);
    sections.push("# Agent Updates\n");
    sections.push("The following updates apply to you. Process each one in order.\n");
    for (const update of updates) {
      sections.push(`## ${update.filename}${update.isEmergency ? " [EMERGENCY]" : ""}\n`);
      sections.push(update.content);
      sections.push("");
      recordApplied(update.filename, "agent", agentId);

      // Move file to completed/ once all agents have received it (or no agents are left waiting)
      const anyAgentStillPending = [...pendingAgentUpdates.values()].some((queue) =>
        queue.some((u) => u.filename === update.filename),
      );
      if (!anyAgentStillPending) {
        await moveToCompleted(update);
      }
    }
  }

  if (sections.length === 0) {
    return undefined;
  }
  return sections.join("\n");
}

/**
 * Check if there are any pending updates at all (useful for logging).
 */
export function hasPendingUpdates(): boolean {
  if (state.pendingSystemUpdates.length > 0) {
    return true;
  }
  for (const [, queue] of pendingAgentUpdates) {
    if (queue.length > 0) {
      return true;
    }
  }
  return false;
}
