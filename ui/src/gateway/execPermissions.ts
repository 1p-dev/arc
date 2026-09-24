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
 * The name a block is stored under, or null when the pattern names no single
 * program. The runtime keeps a blocked entry as the bare program name (it blocks
 * that program however it is invoked) and drops one that is `*` or a glob: an
 * image from before modes does not know `blocked`, and would read a path or a
 * pattern as an allow. The same rule as the runtime's normalizeExecApprovals,
 * pinned by runtime/src/canon/exec-permission-modes.ui-parity.test.ts.
 */
export function blockableProgramName(pattern: string): string | null {
  const name = programNameOf(pattern.trim());
  return name && !/[*?[\]{}~]/u.test(name) ? name : null;
}

/** True when a pattern could name more than one program (`*`, `/opt/tools/*`). */
export function isProgramPattern(value: string): boolean {
  return /[*?[\]{}]/u.test(value);
}

function withBlockedFlag(entry: ExecAllowlistEntry, blocked: boolean): ExecAllowlistEntry {
  const { blocked: _previous, ...rest } = entry;
  return blocked ? { ...rest, blocked: true } : rest;
}

/**
 * Block the entry at `index` by its bare name. Every other entry for the same
 * program goes: a block stops it however it is invoked, so an Always beside it
 * would only contradict it.
 */
function blockAt(entries: ExecAllowlistEntry[], index: number, name: string): ExecAllowlistEntry[] {
  const blocked = { ...withBlockedFlag(entries[index], true), pattern: name };
  return entries.flatMap((entry, position) => {
    if (position === index) return [blocked];
    return programNameOf(entry.pattern.trim()) === name ? [] : [entry];
  });
}

/**
 * Allow a program for good, or block it. An allow is kept as typed, a name
 * (`rsync`, matched wherever PATH finds it) or a path; a block is kept by name
 * only, and one naming no single program is refused (the edit changes nothing).
 * A program already on the list changes state rather than appearing twice.
 */
export function addProgram(agentId: string, program: string, blocked: boolean): ApprovalsEdit {
  const typed = program.trim();
  const name = blocked ? blockableProgramName(typed) : null;
  return (file) => {
    if (blocked && !name) return file;
    return withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) => {
        const pattern = blocked ? (name as string) : typed;
        const existing = entries.findIndex((entry) => entry.pattern === pattern);
        if (blocked) {
          const withEntry = existing >= 0 ? entries : [...entries, { pattern }];
          return blockAt(withEntry, existing >= 0 ? existing : withEntry.length - 1, pattern);
        }
        if (existing >= 0) {
          entries[existing] = withBlockedFlag(entries[existing], false);
          return entries;
        }
        return [...entries, { pattern }];
      }),
    );
  };
}

/** Switch one entry between Always and Blocked. A pattern that names no single program cannot be blocked. */
export function setProgramBlocked(agentId: string, key: string, blocked: boolean): ApprovalsEdit {
  return (file) =>
    withAgent(file, agentId, (record) =>
      withAllowlist(record, (entries) => {
        const index = entries.findIndex((entry) => entryKey(entry) === key);
        if (index < 0) return entries;
        if (!blocked) {
          entries[index] = withBlockedFlag(entries[index], false);
          return entries;
        }
        const name = blockableProgramName(entries[index].pattern);
        return name ? blockAt(entries, index, name) : entries;
      }),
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
  /** False for a pattern that names no single program (`*`, a glob): it cannot be blocked. */
  blockable: boolean;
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
        blockable: blockableProgramName(pattern) !== null,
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
