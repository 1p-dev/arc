import type { GatewayClient } from "./client";
// Relative, not "@/": the runtime's parity test loads this module by path to
// check readAgentPermissions against the gate's own resolveExecPermissionMode.
import {
  describeProgram,
  isPermissionMode,
  programNameOf,
  type PermissionMode,
} from "../lib/permissionModes";

/**
 * The permission modes' storage, as the Permissions tab reads and writes it.
 *
 * Everything lives in the runtime's `exec-approvals.json`: the site default in
 * `defaults.mode`, an agent's own mode in `agents.<id>.mode`, and the programs
 * answered Always or blocked in `agents.<id>.allowlist` (a `blocked: true`
 * entry never runs). `exec.approvals.get` returns the file with a hash and
 * `exec.approvals.set` writes the whole file back, refused unless the hash it
 * is given is still current. Both are admin-scoped gateway methods: no agent
 * tool reaches them (plan section 9, agents never change permissions).
 *
 * Every change is a pure edit of the file, applied to the latest snapshot. When
 * the file changed underneath (an Always answered on a card while the tab was
 * open), the edit is replayed once on a fresh read rather than overwriting the
 * other change.
 */

export type ExecAllowlistEntry = {
  id?: string;
  pattern: string;
  /** The operator blocked this program: it never runs. */
  blocked?: boolean;
  lastUsedAt?: number;
  lastUsedCommand?: string;
  lastResolvedPath?: string;
};

export type ExecApprovalsAgentRecord = {
  security?: string;
  ask?: string;
  askFallback?: string;
  autoAllowSkills?: boolean;
  mode?: PermissionMode;
  allowlist?: ExecAllowlistEntry[];
};

export type ExecApprovalsFile = {
  version: 1;
  socket?: { path?: string; token?: string };
  defaults?: Omit<ExecApprovalsAgentRecord, "allowlist">;
  agents?: Record<string, ExecApprovalsAgentRecord>;
};

export type ExecApprovalsSnapshot = {
  path: string;
  exists: boolean;
  hash: string;
  file: ExecApprovalsFile;
};

/** A change to the file. Never mutates its input. */
export type ApprovalsEdit = (file: ExecApprovalsFile) => ExecApprovalsFile;

/** The runtime's refusal when the file changed since the hash was read. */
const STALE_HASH_PATTERN = /changed since last load|base hash/iu;

export class ExecApprovalsWriteError extends Error {
  readonly stale: boolean;
  constructor(message: string, stale: boolean) {
    super(message);
    this.name = "ExecApprovalsWriteError";
    this.stale = stale;
  }
}

function readSnapshot(payload: unknown): ExecApprovalsSnapshot {
  const record = (payload ?? {}) as Partial<ExecApprovalsSnapshot>;
  const file = record.file && typeof record.file === "object" ? record.file : { version: 1 as const };
  return {
    path: typeof record.path === "string" ? record.path : "",
    exists: record.exists === true,
    hash: typeof record.hash === "string" ? record.hash : "",
    file: { ...file, version: 1 },
  };
}

export async function getExecApprovals(gateway: GatewayClient): Promise<ExecApprovalsSnapshot> {
  const response = await gateway.request("exec.approvals.get", {});
  if (!response.ok) {
    throw new Error(response.error?.message ?? "Could not read the permission settings.");
  }
  return readSnapshot(response.payload);
}

export async function setExecApprovals(
  gateway: GatewayClient,
  file: ExecApprovalsFile,
  baseHash: string,
): Promise<ExecApprovalsSnapshot> {
  const response = await gateway.request("exec.approvals.set", {
    file,
    ...(baseHash ? { baseHash } : {}),
  });
  if (!response.ok) {
    const message = response.error?.message ?? "Could not save the permission settings.";
    throw new ExecApprovalsWriteError(message, STALE_HASH_PATTERN.test(message));
  }
  return readSnapshot(response.payload);
}

/**
 * Apply one edit: to `snapshot` with its hash, and, if the file changed in the
 * meantime, once more to a fresh read. A second refusal is reported, not retried.
 */
export async function applyApprovalsEdit(
  gateway: GatewayClient,
  snapshot: ExecApprovalsSnapshot,
  edit: ApprovalsEdit,
): Promise<ExecApprovalsSnapshot> {
  try {
    return await setExecApprovals(gateway, edit(snapshot.file), snapshot.hash);
  } catch (error) {
    if (!(error instanceof ExecApprovalsWriteError) || !error.stale) throw error;
    const fresh = await getExecApprovals(gateway);
    return setExecApprovals(gateway, edit(fresh.file), fresh.hash);
  }
}

// -- Edits ------------------------------------------------------------------

function withAgent(
  file: ExecApprovalsFile,
  agentId: string,
  change: (record: ExecApprovalsAgentRecord) => ExecApprovalsAgentRecord,
): ExecApprovalsFile {
  const agents = { ...(file.agents ?? {}) };
  const next = change({ ...(agents[agentId] ?? {}) });
  if (Object.keys(next).length === 0) delete agents[agentId];
  else agents[agentId] = next;
  return { ...file, agents };
}

function withAllowlist(
  record: ExecApprovalsAgentRecord,
  change: (entries: ExecAllowlistEntry[]) => ExecAllowlistEntry[],
): ExecApprovalsAgentRecord {
  const entries = change([...(record.allowlist ?? [])]);
  const { allowlist: _previous, ...rest } = record;
  return entries.length > 0 ? { ...rest, allowlist: entries } : rest;
}

/** An entry's identity on the tab: its id when it has one, else its pattern. */
export function entryKey(entry: ExecAllowlistEntry): string {
  return entry.id ?? entry.pattern;
}

/** The site default, which every agent without its own setting follows. */
export function setSiteMode(mode: PermissionMode): ApprovalsEdit {
  return (file) => ({ ...file, defaults: { ...(file.defaults ?? {}), mode } });
}

/** An agent's own mode, or `null` to follow the site default again. */
export function setAgentMode(agentId: string, mode: PermissionMode | null): ApprovalsEdit {
  return (file) =>
    withAgent(file, agentId, (record) => {
      const { mode: _previous, ...rest } = record;
      return mode ? { ...rest, mode } : rest;
    });
}

/**
 * Allow a program for good, or block it, by name (`rsync`) or path. The runtime
 * matches a bare name wherever PATH finds the program, and a blocked entry
 * stops it however it is invoked. A program already on the list changes state
 * rather than appearing twice.
 */
export function addProgram(agentId: string, program: string, blocked: boolean): ApprovalsEdit {
  const pattern = program.trim();
  return (file) =>
    withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) => {
        const existing = entries.findIndex((entry) => entry.pattern === pattern);
        if (existing >= 0) {
          entries[existing] = withBlockedFlag(entries[existing], blocked);
          return entries;
        }
        return [...entries, blocked ? { pattern, blocked: true } : { pattern }];
      }),
    );
}

function withBlockedFlag(entry: ExecAllowlistEntry, blocked: boolean): ExecAllowlistEntry {
  const { blocked: _previous, ...rest } = entry;
  return blocked ? { ...rest, blocked: true } : rest;
}

/** Switch one entry between Always and Blocked. */
export function setProgramBlocked(agentId: string, key: string, blocked: boolean): ApprovalsEdit {
  return (file) =>
    withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) =>
        entries.map((entry) => (entryKey(entry) === key ? withBlockedFlag(entry, blocked) : entry)),
      ),
    );
}

/** Take one entry off the list: an Always program asks again, a blocked one may run again. */
export function removeProgram(agentId: string, key: string): ApprovalsEdit {
  return (file) =>
    withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) => entries.filter((entry) => entryKey(entry) !== key)),
    );
}

/** Drop the agent's blocked programs: the individual changes a preset clears. */
export function clearBlockedPrograms(agentId: string): ApprovalsEdit {
  return (file) =>
    withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) => entries.filter((entry) => entry.blocked !== true)),
    );
}

export function composeEdits(...edits: ApprovalsEdit[]): ApprovalsEdit {
  return (file) => edits.reduce((current, edit) => edit(current), file);
}

// -- Reading ----------------------------------------------------------------

export type ProgramRow = {
  key: string;
  pattern: string;
  /** `python3`, from the pattern's last path segment. */
  name: string;
  /** The pattern when it is a path, shown beside the name. */
  path: string | null;
  icon: string;
  blocked: boolean;
};

export type AgentPermissionView = {
  /** Null before the instance has chosen a site default (not yet migrated). */
  siteMode: PermissionMode | null;
  /** The agent's own mode, or null when it follows the site default. */
  ownMode: PermissionMode | null;
  /**
   * What it runs under and where that comes from: its own mode (`agent`), else
   * the site default (`site`), else null, which means the instance has not been
   * through the permission-modes migration and the gate behaves as it did
   * before modes. The runtime's resolveExecPermissionMode, read the same way.
   */
  mode: PermissionMode | null;
  source: "agent" | "site" | null;
  programs: ProgramRow[];
  blockedCount: number;
  /** Every agent with a setting of its own, for the site default section. */
  agentsWithOwnMode: Array<{ agentId: string; mode: PermissionMode }>;
};

export function readAgentPermissions(file: ExecApprovalsFile, agentId: string): AgentPermissionView {
  const siteMode = isPermissionMode(file.defaults?.mode) ? file.defaults.mode : null;
  const record = file.agents?.[agentId];
  const ownMode = isPermissionMode(record?.mode) ? record.mode : null;
  const programs = (record?.allowlist ?? [])
    .filter((entry) => typeof entry.pattern === "string" && entry.pattern.trim() !== "")
    .map((entry): ProgramRow => {
      const pattern = entry.pattern.trim();
      const isPath = /[\\/~]/u.test(pattern);
      return {
        key: entryKey(entry),
        pattern,
        name: programNameOf(pattern) || pattern,
        path: isPath ? pattern : null,
        icon: describeProgram(pattern).icon,
        blocked: entry.blocked === true,
      };
    });
  const agentsWithOwnMode = Object.entries(file.agents ?? {})
    .filter(([id, agent]) => id !== "*" && isPermissionMode(agent?.mode))
    .map(([id, agent]) => ({ agentId: id, mode: agent.mode as PermissionMode }))
    .sort((left, right) => left.agentId.localeCompare(right.agentId));
  return {
    siteMode,
    ownMode,
    mode: ownMode ?? siteMode,
    source: ownMode ? "agent" : siteMode ? "site" : null,
    programs,
    blockedCount: programs.filter((row) => row.blocked).length,
    agentsWithOwnMode,
  };
}
