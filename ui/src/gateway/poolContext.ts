/**
 * What `routing.test` says about the account pool a chat (or an agent) would run on, read the way the runtime wrote it
 * (`activePool`, `sessionPool`, `projectPoolPolicy`). The runtime owns every rule here (which tier won, which pools a
 * project allows without asking, who pays); this file only reads the answer, so the chooser never recomputes a rule
 * of its own.
 */

import { readDamagedChat } from "@/lib/damaged-chat";

/** Sentinel active-pool id returned by the runtime when the pool store could not be read. */
export const UNREADABLE_ACTIVE_POOL_ID = "__unreadable__";

/** The tier of the ladder that chose the pool (`ActivePoolSource` in the runtime). */
export type ActivePoolSource = "session_explicit" | "session_inherited" | "agent" | "project" | "default";

const ACTIVE_POOL_SOURCES: readonly ActivePoolSource[] = [
  "session_explicit",
  "session_inherited",
  "agent",
  "project",
  "default",
];

/** What a chat would fall back to if its own pool were cleared. */
export type PoolFallback = { id: string; name: string; source: ActivePoolSource };

/** The pool in force and why. */
export type ActivePoolInfo = {
  id: string;
  name: string;
  source: ActivePoolSource;
  /** False when the stored pool id no longer exists: the chat is fenced, never quietly on the Default Pool. */
  exists: boolean;
  /** True when a store was unreadable on a fenced install and the runtime returned an empty Default Pool fence. */
  storeUnavailableFenced?: boolean;
  /** Who pays, in the runtime's words; the same line the agent's pool card shows. */
  payerSummary: string | null;
  /** Present when the chat has a pool of its own: what clearing it would fall back to. */
  inheritedFallback: PoolFallback | null;
};

/** The chat's own pool, as stored on its session row. */
export type SessionPoolInfo = {
  poolId: string;
  assignedBy: "operator" | "agent" | "inherited" | null;
  /** Whether helpers started from this chat run on the same pool (on unless the row says off). */
  coversChildren: boolean;
};

/** The chat's project and the pools it lets agents use without asking. */
export type ProjectPoolPolicy = {
  projectId: string;
  projectName: string | null;
  defaultPoolId: string | null;
  /** As saved on the project; empty when nothing is saved. */
  allowedPools: string[];
  /** The pools agents here may use without asking (the runtime's own rule: the saved allowed pools when there are any, else the project's default pool alone, else the Default Pool alone). */
  effectiveAllowedPools: string[];
};

export type PoolContext = {
  activePool: ActivePoolInfo | null;
  sessionPool: SessionPoolInfo | null;
  projectPoolPolicy: ProjectPoolPolicy | null;
};

export const NO_POOL_CONTEXT: PoolContext = { activePool: null, sessionPool: null, projectPoolPolicy: null };

/**
 * Whether the runtime reported that the account pool settings could not be read
 * (`storeUnavailableFenced: true` or sentinel id `__unreadable__`). Checked before `exists` and `source`.
 */
export function isActivePoolUnreadable(
  active: Pick<ActivePoolInfo, "id" | "storeUnavailableFenced"> | null | undefined,
): boolean {
  if (!active) return false;
  return active.storeUnavailableFenced === true || active.id === UNREADABLE_ACTIVE_POOL_ID;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readSource(value: unknown): ActivePoolSource | null {
  return typeof value === "string" && (ACTIVE_POOL_SOURCES as readonly string[]).includes(value)
    ? (value as ActivePoolSource)
    : null;
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim())
    : [];
}

function parseFallback(raw: unknown): PoolFallback | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw.id);
  const source = readSource(raw.source);
  if (!id || !source) return null;
  return { id, name: readString(raw.name) ?? id, source };
}

function parseActivePool(raw: unknown): ActivePoolInfo | null {
  if (!isRecord(raw)) return null;
  const id = readString(raw.id);
  const source = readSource(raw.source);
  if (!id || !source) return null;
  return {
    id,
    name: readString(raw.name) ?? id,
    source,
    exists: raw.exists !== false,
    ...(raw.storeUnavailableFenced === true ? { storeUnavailableFenced: true } : {}),
    payerSummary: readString(raw.payerSummary),
    inheritedFallback: parseFallback(raw.inheritedFallback),
  };
}

function parseSessionPool(raw: unknown): SessionPoolInfo | null {
  if (!isRecord(raw)) return null;
  const poolId = readString(raw.poolId);
  if (!poolId) return null;
  const assignedBy = raw.assignedBy === "operator" || raw.assignedBy === "agent" || raw.assignedBy === "inherited" ? raw.assignedBy : null;
  return { poolId, assignedBy, coversChildren: raw.coversChildren !== false };
}

function parseProjectPolicy(raw: unknown): ProjectPoolPolicy | null {
  if (!isRecord(raw)) return null;
  const projectId = readString(raw.projectId);
  if (!projectId) return null;
  const allowedPools = readStringList(raw.allowedPools);
  const effective = readStringList(raw.effectiveAllowedPools);
  return {
    projectId,
    projectName: readString(raw.projectName),
    defaultPoolId: readString(raw.defaultPoolId),
    allowedPools,
    // A runtime that sent no effective list is read as the saved one, so a pick is never gated on a guess.
    effectiveAllowedPools: effective.length > 0 ? effective : allowedPools,
  };
}

/**
 * The pool facts of a `routing.test` payload; every part is null when the runtime did not send it. A chat whose stored
 * settings are damaged has none: the route in that answer is what a chat with no pool of its own would get.
 */
export function parsePoolContext(payload: unknown): PoolContext {
  if (!isRecord(payload) || readDamagedChat(payload)) return NO_POOL_CONTEXT;
  return {
    activePool: parseActivePool(payload.activePool),
    sessionPool: parseSessionPool(payload.sessionPool),
    projectPoolPolicy: parseProjectPolicy(payload.projectPoolPolicy),
  };
}
