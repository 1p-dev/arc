/**
 * The flow provider STORE: the four tables and the operations over them.
 *
 * Split (series 17B-e) into three by responsibility -- the type vocabulary in
 * `provider-types.ts`, the PROVIDER.md reader and its YAML subset in
 * `provider-manifest.ts`, and the store here. This file stays the ENTRY POINT
 * and re-exports the types, so no consumer and no seam export changed.
 */
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { workspaceList } from "../../workspaces/manager.js";
import { parseKind, parseRunStatus, parseState, readProviderManifest, sha256 } from "./provider-manifest.js";
import type {
  EmitFlowProviderEventParams,
  FlowProvider,
  FlowProviderEvent,
  FlowProviderKind,
  FlowProviderManagedBy,
  FlowProviderRun,
  FlowProviderRunStatus,
  FlowProviderState,
} from "./provider-types.js";
import { newId } from "./runs.js";

export type {
  EmitFlowProviderEventParams,
  FlowProvider,
  FlowProviderEvent,
  FlowProviderKind,
  FlowProviderManagedBy,
  FlowProviderRun,
  FlowProviderRunStatus,
  FlowProviderState,
} from "./provider-types.js";

function sql(value: unknown): SQLInputValue {
  return (value === undefined ? null : value) as SQLInputValue;
}

function nowIso(): string {
  return new Date().toISOString();
}

export async function discoverFlowProviders(
  params: {
    workspaceId?: string;
  } = {},
): Promise<FlowProvider[]> {
  const workspaces = await workspaceList();
  const providers: FlowProvider[] = [];
  for (const workspace of workspaces) {
    if (!workspace.localPath) {
      continue;
    }
    if (params.workspaceId && workspace.id !== params.workspaceId) {
      continue;
    }
    const root = nodePath.join(workspace.localPath, "trigger-providers");
    if (!nodeFs.existsSync(root)) {
      continue;
    }
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const providerPath = nodePath.join(root, entry.name, "PROVIDER.md");
      if (!nodeFs.existsSync(providerPath)) {
        continue;
      }
      const provider = readProviderManifest({
        workspaceId: workspace.id,
        providerPath,
        directoryName: entry.name,
      });
      providers.push(upsertDiscoveredProvider(provider));
    }
  }
  return providers.toSorted((a, b) => {
    if (a.workspaceId !== b.workspaceId) {
      return a.workspaceId.localeCompare(b.workspaceId);
    }
    return a.name.localeCompare(b.name);
  });
}

export function getFlowProvider(providerId: string): FlowProvider | null {
  const row = getDb().prepare("SELECT * FROM flow_providers WHERE id = ?").get(providerId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToProvider(row) : null;
}

export function listFlowProviders(
  params: {
    workspaceId?: string;
    state?: FlowProviderState;
  } = {},
): FlowProvider[] {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (params.workspaceId) {
    // Sentinel workspaceId="*" rows (channel-adapter providers) are
    // workspace-agnostic — surface them in every workspace's list.
    clauses.push("(workspaceId = ? OR workspaceId = '*')");
    args.push(params.workspaceId);
  }
  if (params.state) {
    clauses.push("state = ?");
    args.push(params.state);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = getDb()
    .prepare(`SELECT * FROM flow_providers ${where} ORDER BY workspaceId, name`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToProvider);
}

export function setFlowProviderState(params: {
  providerId: string;
  state: FlowProviderState;
  approvedBy?: string | null;
  lastError?: string | null;
}): FlowProvider {
  const provider = getFlowProvider(params.providerId);
  if (!provider) {
    throw new Error(`provider not found: ${params.providerId}`);
  }
  const approvedAt = params.state === "active" ? nowIso() : provider.approvedAt;
  const approvedBy = params.state === "active" ? (params.approvedBy ?? "operator") : provider.approvedBy;
  const lastError =
    params.lastError !== undefined ? params.lastError : params.state === "active" ? null : provider.lastError;
  getDb()
    .prepare(
      "UPDATE flow_providers SET state = ?, approvedAt = ?, approvedBy = ?, lastError = ?, updatedAt = ? WHERE id = ?",
    )
    .run(params.state, approvedAt, approvedBy, lastError, nowIso(), params.providerId);
  return getFlowProvider(params.providerId)!;
}

export function disableFlowProvider(params: { providerId: string; reason: string }): FlowProvider {
  return setFlowProviderState({
    providerId: params.providerId,
    state: "disabled",
    approvedBy: null,
    lastError: params.reason,
  });
}

export function disableFlowProviders(providers: FlowProvider[], reason: string): number {
  let disabled = 0;
  for (const provider of providers) {
    if (provider.state === "disabled") {
      continue;
    }
    disableFlowProvider({ providerId: provider.id, reason });
    disabled += 1;
  }
  return disabled;
}

export function recordFlowProviderEvent(
  params: EmitFlowProviderEventParams & {
    state: FlowProviderState;
  },
): FlowProviderEvent {
  const provider = getFlowProvider(params.providerId);
  if (!provider) {
    throw new Error(`provider not found: ${params.providerId}`);
  }
  const createdAt = nowIso();
  const payload = params.payload ?? {};
  const eventHash = sha256(
    JSON.stringify({
      providerId: params.providerId,
      type: params.type,
      payload,
      dedupeKey: params.dedupeKey ?? null,
      occurredAt: params.occurredAt ?? null,
    }),
  );
  const event: FlowProviderEvent = {
    id: `flow_provider_event_${newId()}`,
    providerId: params.providerId,
    workspaceId: provider.workspaceId,
    eventType: params.type,
    eventHash,
    dedupeKey: params.dedupeKey ?? null,
    payload,
    state: params.state,
    matchedFlowNames: params.matchedFlowNames ?? [],
    startedRunIds: params.startedRunIds ?? [],
    droppedReason: params.droppedReason ?? null,
    occurredAt: params.occurredAt ?? null,
    createdAt,
  };

  getDb()
    .prepare(
      `INSERT INTO flow_provider_events (
      id, providerId, workspaceId, eventType, eventHash, dedupeKey,
      payloadJson, state, matchedFlowNamesJson, startedRunIdsJson,
      droppedReason, occurredAt, createdAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sql(event.id),
      sql(event.providerId),
      sql(event.workspaceId),
      sql(event.eventType),
      sql(event.eventHash),
      sql(event.dedupeKey),
      JSON.stringify(event.payload),
      sql(event.state),
      JSON.stringify(event.matchedFlowNames),
      JSON.stringify(event.startedRunIds),
      sql(event.droppedReason),
      sql(event.occurredAt),
      sql(event.createdAt),
    );
  return event;
}

export function updateFlowProviderEventDispatch(params: {
  eventId: string;
  matchedFlowNames: string[];
  startedRunIds: string[];
  droppedReason?: string | null;
}): FlowProviderEvent {
  getDb()
    .prepare(
      `UPDATE flow_provider_events
       SET matchedFlowNamesJson = ?, startedRunIdsJson = ?, droppedReason = ?
       WHERE id = ?`,
    )
    .run(
      JSON.stringify(params.matchedFlowNames),
      JSON.stringify(params.startedRunIds),
      params.droppedReason ?? null,
      params.eventId,
    );
  const row = getDb().prepare("SELECT * FROM flow_provider_events WHERE id = ?").get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    throw new Error(`provider event not found: ${params.eventId}`);
  }
  return rowToEvent(row);
}

export function listFlowProviderEvents(
  params: {
    providerId?: string;
    workspaceId?: string;
    limit?: number;
    offset?: number;
  } = {},
): FlowProviderEvent[] {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (params.providerId) {
    clauses.push("providerId = ?");
    args.push(params.providerId);
  }
  if (params.workspaceId) {
    clauses.push("workspaceId = ?");
    args.push(params.workspaceId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const offset = Math.max(params.offset ?? 0, 0);
  const rows = getDb()
    .prepare(`SELECT * FROM flow_provider_events ${where} ORDER BY createdAt DESC LIMIT ${limit} OFFSET ${offset}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToEvent);
}

export function countFlowProviderEventsSince(params: {
  providerId: string;
  sinceIso: string;
  startedOnly?: boolean;
}): number {
  const startedClause = params.startedOnly ? "AND startedRunIdsJson <> '[]'" : "";
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS count
       FROM flow_provider_events
       WHERE providerId = ? AND createdAt >= ? ${startedClause}`,
    )
    .get(params.providerId, params.sinceIso) as { count?: number } | undefined;
  return row?.count ?? 0;
}

export function createFlowProviderRun(params: {
  provider: FlowProvider;
  kind?: FlowProviderKind;
  pid?: number | null;
  command: Record<string, unknown>;
  restartCount?: number;
}): FlowProviderRun {
  const run: FlowProviderRun = {
    id: `flow_provider_run_${newId()}`,
    providerId: params.provider.id,
    workspaceId: params.provider.workspaceId,
    status: "running",
    kind: params.kind ?? params.provider.kind,
    pid: params.pid ?? null,
    command: params.command,
    startedAt: nowIso(),
    stoppedAt: null,
    lastHeartbeatAt: nowIso(),
    restartCount: params.restartCount ?? 0,
    stdout: "",
    stderr: "",
    lastError: null,
  };
  getDb()
    .prepare(
      `INSERT INTO flow_provider_runs (
      id, providerId, workspaceId, status, kind, pid, commandJson, startedAt,
      stoppedAt, lastHeartbeatAt, restartCount, stdout, stderr, lastError
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      run.id,
      run.providerId,
      run.workspaceId,
      run.status,
      run.kind,
      run.pid,
      JSON.stringify(run.command),
      run.startedAt,
      run.stoppedAt,
      run.lastHeartbeatAt,
      run.restartCount,
      run.stdout,
      run.stderr,
      run.lastError,
    );
  return run;
}

export function setFlowProviderRunPid(runId: string, pid: number | null): FlowProviderRun {
  getDb().prepare("UPDATE flow_provider_runs SET pid = ?, lastHeartbeatAt = ? WHERE id = ?").run(pid, nowIso(), runId);
  return requireFlowProviderRun(runId);
}

export function appendFlowProviderRunOutput(runId: string, stream: "stdout" | "stderr", text: string): FlowProviderRun {
  const run = requireFlowProviderRun(runId);
  const next = `${stream === "stdout" ? run.stdout : run.stderr}${text}`.slice(-64_000);
  getDb()
    .prepare(`UPDATE flow_provider_runs SET ${stream} = ?, lastHeartbeatAt = ? WHERE id = ?`)
    .run(next, nowIso(), runId);
  return requireFlowProviderRun(runId);
}

export function finishFlowProviderRun(params: {
  runId: string;
  status: Exclude<FlowProviderRunStatus, "running">;
  error?: string | null;
}): FlowProviderRun {
  const run = requireFlowProviderRun(params.runId);
  if (run.status !== "running") {
    return run;
  }
  getDb()
    .prepare(
      `UPDATE flow_provider_runs
     SET status = ?, stoppedAt = ?, lastHeartbeatAt = ?, lastError = ?
     WHERE id = ?`,
    )
    .run(params.status, nowIso(), nowIso(), params.error ?? null, params.runId);
  return requireFlowProviderRun(params.runId);
}

export function getFlowProviderRun(runId: string): FlowProviderRun | null {
  const row = getDb().prepare("SELECT * FROM flow_provider_runs WHERE id = ?").get(runId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRun(row) : null;
}

export function listFlowProviderRuns(
  params: {
    providerId?: string;
    workspaceId?: string;
    status?: FlowProviderRunStatus;
    limit?: number;
    offset?: number;
  } = {},
): FlowProviderRun[] {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (params.providerId) {
    clauses.push("providerId = ?");
    args.push(params.providerId);
  }
  if (params.workspaceId) {
    clauses.push("workspaceId = ?");
    args.push(params.workspaceId);
  }
  if (params.status) {
    clauses.push("status = ?");
    args.push(params.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const offset = Math.max(params.offset ?? 0, 0);
  const rows = getDb()
    .prepare(`SELECT * FROM flow_provider_runs ${where} ORDER BY startedAt DESC LIMIT ${limit} OFFSET ${offset}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToRun);
}

export function getFlowProviderState(providerId: string, key: string): unknown {
  const row = getDb()
    .prepare("SELECT valueJson FROM flow_provider_state WHERE providerId = ? AND key = ?")
    .get(providerId, key) as { valueJson?: string } | undefined;
  return row?.valueJson ? JSON.parse(row.valueJson) : null;
}

export function setFlowProviderStateValue(providerId: string, key: string, value: unknown): void {
  getDb()
    .prepare(
      `INSERT INTO flow_provider_state (providerId, key, valueJson, updatedAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(providerId, key) DO UPDATE SET
       valueJson = excluded.valueJson,
       updatedAt = excluded.updatedAt`,
    )
    .run(providerId, key, JSON.stringify(value ?? null), nowIso());
}

export function deleteFlowProviderStateValue(providerId: string, key: string): number {
  const result = getDb()
    .prepare("DELETE FROM flow_provider_state WHERE providerId = ? AND key = ?")
    .run(providerId, key);
  return Number(result.changes ?? 0);
}

/**
 * The raw column values an upsert would write, for the columns its ON CONFLICT
 * clause actually sets. Read raw rather than through `rowToProvider` so the
 * comparison is against what is stored, not against a parse-and-reserialise of
 * it.
 */
function readProviderColumns(id: string): Record<string, unknown> | undefined {
  return getDb().prepare("SELECT * FROM flow_providers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
}

/**
 * A CONVERGED SWEEP MUST NOT WRITE.
 *
 * Both upserts run on a timer -- `channelProviderReconciler` every 60 seconds,
 * discovery on every reconcile -- and both used to set
 * `updatedAt = excluded.updatedAt` unconditionally, so every row was rewritten
 * on every tick even when all twelve fields were identical sweep to sweep
 * (verify-51: 4 then 8 rows "updated" within two minutes of boot, with a
 * semantic diff of 18 rows x 12 fields showing nothing changed). Same class as
 * the boot config writer this round removed.
 *
 * `written` names only the columns the caller's ON CONFLICT clause sets, so
 * "unchanged" means exactly "this write would change nothing" -- a field the
 * clause preserves (state on the discovery path, createdAt on both) cannot
 * force a needless write, and a field it does set cannot hide a real one.
 */
function upsertWouldChangeNothing(
  existing: Record<string, unknown> | undefined,
  written: Record<string, unknown>,
): boolean {
  if (!existing) {
    return false;
  }
  return Object.entries(written).every(([column, value]) => (existing[column] ?? null) === value);
}

/**
 * A provider found on disk, under the id its row has. An import can bring a
 * provider into a workspace with another id than its own, and the provider
 * keeps the id it had: found by workspace and name, it is updated in place. A
 * second row of that name would be refused, which stopped the listing for
 * every workspace.
 */
function underItsRowId(found: FlowProvider): FlowProvider {
  const row = getDb()
    .prepare("SELECT id FROM flow_providers WHERE workspaceId = ? AND name = ?")
    .get(found.workspaceId, found.name) as { id: string } | undefined;
  return row ? { ...found, id: row.id } : found;
}

function upsertDiscoveredProvider(found: FlowProvider): FlowProvider {
  const discovered = underItsRowId(found);
  const existing = getFlowProvider(discovered.id);
  const state = existing?.state ?? discovered.state;
  const createdAt = existing?.createdAt ?? discovered.createdAt;
  const approvedAt = existing?.approvedAt ?? null;
  const approvedBy = existing?.approvedBy ?? null;
  // A successful re-discovery clears a stale error so provider health can be
  // judged by lastError, not state alone -- but ONLY when the reconciled state
  // is healthy (active/draft). When we PRESERVE an existing `disabled` state
  // (line above), we must also preserve the error explaining WHY it's disabled
  // (e.g. a runtime rate-limit auto-disable, whose reason lives on `existing`
  // and is absent from the freshly-read `discovered` manifest). Otherwise the
  // reconcile silently wipes the auto-disable reason. Paired with the
  // `lastError = excluded.lastError` clause below.
  const lastError =
    state === "disabled" ? (existing?.lastError ?? discovered.lastError ?? null) : (discovered.lastError ?? null);
  const managedBy = existing?.managedBy ?? discovered.managedBy ?? "compiled-artifact";
  const manifestJson = JSON.stringify(discovered.manifest);
  const artifactJson = discovered.artifact === undefined ? null : JSON.stringify(discovered.artifact);
  if (
    upsertWouldChangeNothing(readProviderColumns(discovered.id), {
      workspaceId: discovered.workspaceId,
      name: discovered.name,
      description: discovered.description ?? null,
      path: discovered.path,
      kind: discovered.kind,
      manifestHash: discovered.manifestHash,
      manifestJson,
      artifactJson,
      lastError,
    })
  ) {
    return existing!;
  }
  const updatedAt = nowIso();
  getDb()
    .prepare(
      `INSERT INTO flow_providers (
      id, workspaceId, name, description, path, kind, state, manifestHash,
      manifestJson, artifactJson, createdAt, updatedAt, approvedAt, approvedBy,
      lastError, managedBy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspaceId = excluded.workspaceId,
      name = excluded.name,
      description = excluded.description,
      path = excluded.path,
      kind = excluded.kind,
      manifestHash = excluded.manifestHash,
      manifestJson = excluded.manifestJson,
      artifactJson = excluded.artifactJson,
      updatedAt = excluded.updatedAt,
      lastError = excluded.lastError`,
    )
    .run(
      sql(discovered.id),
      sql(discovered.workspaceId),
      sql(discovered.name),
      sql(discovered.description),
      sql(discovered.path),
      sql(discovered.kind),
      sql(state),
      sql(discovered.manifestHash),
      manifestJson,
      artifactJson,
      sql(createdAt),
      sql(updatedAt),
      sql(approvedAt),
      sql(approvedBy),
      sql(lastError),
      sql(managedBy),
    );
  return getFlowProvider(discovered.id)!;
}

/**
 * Upsert a channel-adapter-managed provider. Distinct from
 * `upsertDiscoveredProvider` (which is for compiled-artifact providers
 * read from disk): this one writes the row reflecting a Player One
 * channel adapter's enabled state, and keeps managedBy as
 * `channel-adapter` regardless of any prior row.
 *
 * Used by `channelProviderReconciler`. The state in the DB tracks the
 * adapter's `enabled()` directly — there's no draft-then-approve
 * lifecycle for channel-managed providers.
 */
export function upsertChannelAdapterProvider(provider: FlowProvider): FlowProvider {
  const existing = getFlowProvider(provider.id);
  const createdAt = existing?.createdAt ?? provider.createdAt ?? nowIso();
  const approvedAt = existing?.approvedAt ?? provider.approvedAt;
  const approvedBy = existing?.approvedBy ?? provider.approvedBy;
  const manifestJson = JSON.stringify(provider.manifest);
  if (
    upsertWouldChangeNothing(readProviderColumns(provider.id), {
      workspaceId: provider.workspaceId,
      name: provider.name,
      description: provider.description ?? null,
      path: provider.path,
      kind: provider.kind,
      state: provider.state,
      manifestHash: provider.manifestHash,
      manifestJson,
      lastError: provider.lastError ?? null,
      managedBy: "channel-adapter",
    })
  ) {
    return existing!;
  }
  const updatedAt = nowIso();
  getDb()
    .prepare(
      `INSERT INTO flow_providers (
      id, workspaceId, name, description, path, kind, state, manifestHash,
      manifestJson, artifactJson, createdAt, updatedAt, approvedAt, approvedBy,
      lastError, managedBy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspaceId = excluded.workspaceId,
      name = excluded.name,
      description = excluded.description,
      path = excluded.path,
      kind = excluded.kind,
      state = excluded.state,
      manifestHash = excluded.manifestHash,
      manifestJson = excluded.manifestJson,
      updatedAt = excluded.updatedAt,
      lastError = excluded.lastError,
      managedBy = excluded.managedBy`,
    )
    .run(
      sql(provider.id),
      sql(provider.workspaceId),
      sql(provider.name),
      sql(provider.description),
      sql(provider.path),
      sql(provider.kind),
      sql(provider.state),
      sql(provider.manifestHash),
      manifestJson,
      null,
      sql(createdAt),
      sql(updatedAt),
      sql(approvedAt),
      sql(approvedBy),
      sql(provider.lastError),
      sql("channel-adapter"),
    );
  return getFlowProvider(provider.id)!;
}

/** List provider rows owned by a specific managedBy value. */
export function listFlowProvidersByManagedBy(managedBy: FlowProviderManagedBy): FlowProvider[] {
  const rows = getDb().prepare("SELECT * FROM flow_providers WHERE managedBy = ?").all(managedBy) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToProvider);
}

function rowToProvider(row: Record<string, unknown>): FlowProvider {
  const manifest = JSON.parse((row.manifestJson as string) || "{}") as Record<string, unknown>;
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    name: row.name as string,
    description: (row.description as string) ?? null,
    path: row.path as string,
    kind: parseKind(row.kind),
    state: parseState(row.state) ?? "draft",
    manifestHash: row.manifestHash as string,
    manifest,
    artifact: row.artifactJson ? JSON.parse(row.artifactJson as string) : undefined,
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
    approvedAt: (row.approvedAt as string) ?? null,
    approvedBy: (row.approvedBy as string) ?? null,
    lastError: (row.lastError as string) ?? null,
    managedBy: parseManagedBy(row.managedBy),
  };
}

function parseManagedBy(value: unknown): FlowProviderManagedBy {
  return value === "channel-adapter" ? "channel-adapter" : "compiled-artifact";
}

function rowToEvent(row: Record<string, unknown>): FlowProviderEvent {
  return {
    id: row.id as string,
    providerId: row.providerId as string,
    workspaceId: row.workspaceId as string,
    eventType: row.eventType as string,
    eventHash: row.eventHash as string,
    dedupeKey: (row.dedupeKey as string) ?? null,
    payload: JSON.parse((row.payloadJson as string) || "{}"),
    state: parseState(row.state) ?? "draft",
    matchedFlowNames: JSON.parse((row.matchedFlowNamesJson as string) || "[]") as string[],
    startedRunIds: JSON.parse((row.startedRunIdsJson as string) || "[]") as string[],
    droppedReason: (row.droppedReason as string) ?? null,
    occurredAt: (row.occurredAt as string) ?? null,
    createdAt: row.createdAt as string,
  };
}

function rowToRun(row: Record<string, unknown>): FlowProviderRun {
  return {
    id: row.id as string,
    providerId: row.providerId as string,
    workspaceId: row.workspaceId as string,
    status: parseRunStatus(row.status),
    kind: parseKind(row.kind),
    pid: typeof row.pid === "number" ? row.pid : null,
    command: JSON.parse((row.commandJson as string) || "{}") as Record<string, unknown>,
    startedAt: row.startedAt as string,
    stoppedAt: (row.stoppedAt as string) ?? null,
    lastHeartbeatAt: (row.lastHeartbeatAt as string) ?? null,
    restartCount: Number(row.restartCount ?? 0),
    stdout: (row.stdout as string) ?? "",
    stderr: (row.stderr as string) ?? "",
    lastError: (row.lastError as string) ?? null,
  };
}

function requireFlowProviderRun(runId: string): FlowProviderRun {
  const run = getFlowProviderRun(runId);
  if (!run) {
    throw new Error(`provider run not found: ${runId}`);
  }
  return run;
}
