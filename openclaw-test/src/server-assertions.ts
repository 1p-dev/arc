/**
 * SSH-based server-side assertion helpers.
 *
 * These query the gateway host directly to verify database state,
 * config, processes, and filesystem -- the ground truth.
 */

import type { GatewaySSH } from "./ssh-client.js";

// --- Database state ---

/** Assert a job exists in the DB with the expected status. */
export async function expectJobInDb(
  ssh: GatewaySSH,
  jobId: string,
  expected: { status?: string },
): Promise<void> {
  const rows = await ssh.queryDb(`SELECT * FROM jobs WHERE id = '${jobId}'`);
  if (rows.length === 0) {
    throw new Error(`Expected job "${jobId}" in database, but it was not found.`);
  }
  const job = rows[0];
  if (expected.status && job.status !== expected.status) {
    throw new Error(
      `Expected job "${jobId}" status to be "${expected.status}", got "${job.status}".`,
    );
  }
}

/** Assert a specific count of tasks in a given status for a job. */
export async function expectTaskCountInDb(
  ssh: GatewaySSH,
  jobId: string,
  status: string,
  count: number,
): Promise<void> {
  const rows = await ssh.queryDb(
    `SELECT COUNT(*) as cnt FROM tasks WHERE jobId = '${jobId}' AND status = '${status}'`,
  );
  const actual = Number((rows[0] as Record<string, unknown>)?.cnt ?? 0);
  if (actual !== count) {
    throw new Error(
      `Expected ${count} task(s) with status "${status}" for job "${jobId}", found ${actual}.`,
    );
  }
}

/** Assert a run has the expected status in the DB. */
export async function expectRunStatusInDb(
  ssh: GatewaySSH,
  jobId: string,
  runId: string,
  status: string,
): Promise<void> {
  const rows = await ssh.queryDb(
    `SELECT status FROM runs WHERE id = '${runId}' AND jobId = '${jobId}'`,
  );
  if (rows.length === 0) {
    throw new Error(`Expected run "${runId}" for job "${jobId}" in database, but not found.`);
  }
  const actual = (rows[0] as Record<string, unknown>).status;
  if (actual !== status) {
    throw new Error(`Expected run "${runId}" status "${status}", got "${actual}".`);
  }
}

// --- Config state ---

/** Assert a tool is in the deny list. */
export async function expectToolDenied(ssh: GatewaySSH, toolName: string): Promise<void> {
  const config = await ssh.gatewayConfig();
  const tools = config.tools as Record<string, unknown> | undefined;
  const deny = (tools?.deny ?? []) as string[];
  if (!deny.includes(toolName)) {
    throw new Error(`Expected "${toolName}" in tools.deny, but deny list is: [${deny.join(", ")}]`);
  }
}

/** Assert a plugin is loaded (exists in extensions directory). */
export async function expectPluginLoaded(ssh: GatewaySSH, pluginName: string): Promise<void> {
  const files = await ssh.pluginFiles();
  const found = files.some((f) => f.includes(pluginName));
  if (!found) {
    throw new Error(`Expected plugin "${pluginName}" to be deployed, but not found in extension files.`);
  }
}

/** Assert skills are synced to the server. */
export async function expectSkillsSynced(ssh: GatewaySSH, skillNames: string[]): Promise<void> {
  const raw = await ssh.exec("ls ~/.openclaw/skills/ 2>/dev/null || echo ''");
  const dirs = raw.trim().split("\n").filter(Boolean);
  for (const name of skillNames) {
    if (!dirs.includes(name)) {
      throw new Error(`Expected skill "${name}" synced to server, but not found. Skills: [${dirs.join(", ")}]`);
    }
  }
}

// --- Process state ---

/** Assert the gateway service is running. */
export async function expectGatewayRunning(ssh: GatewaySSH): Promise<void> {
  const running = await ssh.isGatewayRunning();
  if (!running) {
    throw new Error("Expected gateway service to be running, but it is not active.");
  }
}

/** Assert no orphaned Docker containers from previous test runs. */
export async function expectNoOrphanedContainers(ssh: GatewaySSH): Promise<void> {
  const containers = await ssh.listDockerContainers();
  const orphaned = containers.filter(
    (c) => c.state === "exited" && c.names.includes("openclaw"),
  );
  if (orphaned.length > 0) {
    throw new Error(
      `Found ${orphaned.length} orphaned OpenClaw container(s): ${orphaned.map((c) => c.names).join(", ")}`,
    );
  }
}

// --- Filesystem ---

/** Assert a workspace directory exists on the server. */
export async function expectWorkspaceExists(ssh: GatewaySSH, workspacePath: string): Promise<void> {
  try {
    await ssh.exec(`test -d ${workspacePath}`);
  } catch {
    throw new Error(`Expected workspace directory "${workspacePath}" to exist, but it does not.`);
  }
}

/** Assert a file exists on the server. */
export async function expectFileExists(ssh: GatewaySSH, path: string): Promise<void> {
  try {
    await ssh.exec(`test -f ${path}`);
  } catch {
    throw new Error(`Expected file "${path}" to exist, but it does not.`);
  }
}

// --- Database schema ---

/** Assert that required tables exist in the orchestration DB. */
export async function expectDbTablesExist(
  ssh: GatewaySSH,
  tables: string[],
): Promise<void> {
  const rows = await ssh.queryDb("SELECT name FROM sqlite_master WHERE type='table'");
  const existing = rows.map((r) => (r as Record<string, unknown>).name as string);
  for (const table of tables) {
    if (!existing.includes(table)) {
      throw new Error(`Expected table "${table}" in database. Found: [${existing.join(", ")}]`);
    }
  }
}
