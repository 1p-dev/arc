import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { relativeWithin } from "../../../canon/paths.js";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import type { VerifiedInboundFileReadGrant } from "../../../sessions/inbound-read-grants.js";
import { type TurnOrigin, turnIsInside } from "../../../sessions/message-origin.js";
import type { TurnUseContext } from "../../../sessions/turn-use-context.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { readAgentJailStatus } from "../../policy/local-resource-principal.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import { readHeldRunTurnOrigin, readRunTurnOrigin } from "../../turn-origin.js";
import { ownerSetupNote } from "./inside-session.js";

/**
 * THE ONE DISPATCH GATE FOR OUTSIDE TURNS (T-1207-owner-flag-at-dispatch).
 *
 * A turn carries the owner flag (`TurnOrigin.origin === "operator"`, positively
 * inside and not marked `sessionRefused`) from whoever started the chain. Every
 * tool call — through an agent run (`pi-tools.before-tool-call.ts`,
 * `pi-tool-definition-adapter.ts`), a direct skill command dispatch
 * (`auto-reply/reply/get-reply-inline-actions.ts`), or the external tool door
 * (`gateway/agent-tool-door-invoke.ts`, `/tools/invoke` and session MCP) —
 * passes here once at dispatch.
 *
 * On an outside turn, only the tight allowlist below runs (`OUTSIDE_TURN_ALLOWLIST`):
 * communication back to teammates/operator, public web lookup, and
 * `tools_load`/`skills_load`. Every other tool (including `read`, `memory_search`,
 * `memory_get`, `context_search`) is refused with the same exact sentence
 * (`OUTSIDE_TURN_REFUSAL_MESSAGE`) and error code (`outside_turn`), naming no
 * policy, account, key or setting. One chat reads another sentence: a direct
 * chat with the owner's mark whose peer the owner list doesn't name is told how
 * the owner names himself (`ownerSetupNote`).
 *
 * Currently sandboxed/jailed agents are outside this gate for contact/visitor
 * turns: their own jail already bounds them, and they serve strangers from
 * their own workspace and memory spaces. Direct `api` and `hook` turns never
 * bypass the gate, even on sandboxed/jailed or Engram agents (T-b491e53fd0ad,
 * T-1211). A sticky `public_agent_marks` entry alone never bypasses the gate:
 * once an agent is unjailed, its outside turns get the outside allowlist like
 * any other local agent. Coordinator-owned Engram sleep sessions likewise keep
 * their own admission boundary unchanged.
 */

export const OUTSIDE_TURN_ERROR_CODE = "outside_turn" as const;

export const OUTSIDE_TURN_REFUSAL_MESSAGE = "This isn't available for other people's chats.";

/**
 * Normalized tool names (via `normalizeToolName`, so `oc_` aliases fold in)
 * that an outside turn may invoke at dispatch (Plan Owner ruling, 7 Dec 22:20).
 */
export const OUTSIDE_TURN_ALLOWLIST: ReadonlySet<string> = new Set([
  "teammate",
  "teammate_send",
  "operator_notify",
  "operator_ask",
  "web_search",
  "web_fetch",
  "tools_load",
  "skills_load",
]);

export type OutsideTurnGateContext = {
  toolName: string;
  /** Tool arguments (used strictly for the exact-path inbound-attachment `read` exception). */
  params?: unknown;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  /** Resolved turn origin for direct dispatch paths without a held runId (e.g. skill tool commands). */
  turnOrigin?: TurnOrigin;
  /** Explicit owner authorization from the external door (gateway token/password on `/tools/invoke`). */
  ownerAuthorized?: boolean;
  /** Turn use context when no runId is held (e.g. session MCP door `sessionTurnUseContext`). */
  useContext?: TurnUseContext;
  /** Whether the calling agent is sandboxed/jailed (keeps its own jail unchanged). */
  sandboxed?: boolean;
};

type InboundReadGrant = {
  workspaceDir: string;
  allowedPaths: ReadonlySet<string>;
  allowedWorkspaceFiles: ReadonlyMap<string, ReadonlySet<string>>;
  workspaceRoots: ReadonlyMap<string, string>;
};

const heldInboundReadGrants = resolveGlobalSingleton(Symbol.for("player-one.outsideTurnInboundReadGrants"), () => ({
  byRunId: new Map<string, InboundReadGrant>(),
})).byRunId;

function hasNoSymlinkSegmentsSync(root: string, relativeDir: string): boolean {
  let current = root;
  for (const segment of relativeDir.split("/").filter((part) => part !== "" && part !== ".")) {
    if (segment === "..") {
      return false;
    }
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function normalizeSafeRelativeWorkspacePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("~")) {
    return null;
  }
  const slashPath = trimmed.replace(/\\/g, "/");
  if (path.isAbsolute(trimmed) || path.posix.isAbsolute(slashPath) || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  if (slashPath.split("/").some((segment) => segment === "..")) {
    return null;
  }
  const normalized = path.posix.normalize(slashPath);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

function canonicalPathForInboundRead(rawPath: string, workspaceDir: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return null;
  }
  const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  const isRelative = !path.isAbsolute(expanded);
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync(workspaceDir);
  } catch {
    resolvedRoot = path.resolve(workspaceDir);
  }
  const candidate = isRelative ? path.resolve(resolvedRoot, expanded) : path.resolve(expanded);
  if (isRelative) {
    const rel = relativeWithin(resolvedRoot, candidate, { realpath: false });
    if (rel) {
      const parentDir = path.posix.dirname(rel);
      if (parentDir !== "." && !hasNoSymlinkSegmentsSync(resolvedRoot, parentDir)) {
        return null;
      }
    }
  }
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return null;
    }
    const real = fs.realpathSync(candidate);
    if (isRelative && real !== candidate) {
      return null;
    }
    if (!isRelative) {
      const relFromConfigured = relativeWithin(workspaceDir, candidate, { realpath: false });
      if (relFromConfigured) {
        const parentDir = path.posix.dirname(relFromConfigured);
        if (parentDir !== "." && !hasNoSymlinkSegmentsSync(resolvedRoot, parentDir)) {
          return null;
        }
        if (real !== path.resolve(resolvedRoot, ...relFromConfigured.split("/"))) {
          return null;
        }
      } else if (real !== candidate) {
        return null;
      }
    }
    return real;
  } catch {
    return null;
  }
}

/**
 * Hold the exact door-supplied inbound attachment paths (and, when present,
 * verified workspace file grants) for one running turn so an outside turn's
 * `read` (and `workspace_read_file` for verified workspace files) may open ONLY
 * the files that message carried. Cleared automatically when the returned
 * release function runs.
 */
export function holdRunInboundAttachmentPaths(
  runId: string | undefined,
  workspaceDir: string | undefined,
  rawPaths: readonly string[] | undefined,
  workspaceFileGrants?: readonly VerifiedInboundFileReadGrant[],
): () => void {
  const id = runId?.trim();
  const root = workspaceDir?.trim();
  if (!id || !root || (!rawPaths?.length && !workspaceFileGrants?.length)) {
    return () => {};
  }
  const allowed = new Set<string>();
  for (const raw of rawPaths ?? []) {
    if (typeof raw !== "string") {
      continue;
    }
    const canonical = canonicalPathForInboundRead(raw, root);
    if (canonical) {
      allowed.add(canonical);
    }
  }
  const allowedWorkspaceFiles = new Map<string, Set<string>>();
  const workspaceRoots = new Map<string, string>();
  for (const entry of workspaceFileGrants ?? []) {
    const wsId = entry.workspaceId?.trim();
    const wsRootRaw = entry.workspaceRoot?.trim();
    const fileRaw = entry.realPath?.trim();
    if (!wsId || !wsRootRaw || !fileRaw) {
      continue;
    }
    try {
      const realRoot = fs.realpathSync(wsRootRaw);
      const stat = fs.lstatSync(fileRaw);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      const realFile = fs.realpathSync(fileRaw);
      const rel = relativeWithin(realRoot, realFile, { realpath: false });
      if (!rel) {
        continue;
      }
      const parentDir = path.posix.dirname(rel);
      if (parentDir !== "." && !hasNoSymlinkSegmentsSync(realRoot, parentDir)) {
        continue;
      }
      allowed.add(realFile);
      workspaceRoots.set(wsId, realRoot);
      const existing = allowedWorkspaceFiles.get(wsId) ?? new Set<string>();
      existing.add(realFile);
      allowedWorkspaceFiles.set(wsId, existing);
    } catch {
      // Fail closed on any grant that cannot be verified on disk.
    }
  }
  if (allowed.size === 0 && allowedWorkspaceFiles.size === 0) {
    return () => {};
  }
  const grant: InboundReadGrant = {
    workspaceDir: root,
    allowedPaths: allowed,
    allowedWorkspaceFiles,
    workspaceRoots,
  };
  heldInboundReadGrants.set(id, grant);
  return () => {
    if (heldInboundReadGrants.get(id) === grant) {
      heldInboundReadGrants.delete(id);
    }
  };
}

/** Reset held inbound attachment read grants (tests only). */
export function resetRunInboundAttachmentPathsForTests(): void {
  heldInboundReadGrants.clear();
}

function extractReadToolPath(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return null;
  }
  const record = params as Record<string, unknown>;
  const pathArg = typeof record.path === "string" && record.path.trim() ? record.path.trim() : null;
  const filePathArg = typeof record.file_path === "string" && record.file_path.trim() ? record.file_path.trim() : null;
  if (pathArg && filePathArg && pathArg !== filePathArg) {
    return null;
  }
  return pathArg ?? filePathArg;
}

function isAllowedReadToolCall(grant: InboundReadGrant, params: unknown): boolean {
  const requestedRaw = extractReadToolPath(params);
  if (!requestedRaw || requestedRaw.includes("\0")) {
    return false;
  }
  const expanded = requestedRaw.startsWith("~/") ? path.join(os.homedir(), requestedRaw.slice(2)) : requestedRaw;
  const isRelative = !path.isAbsolute(expanded);
  let resolvedRoot = grant.workspaceDir;
  try {
    resolvedRoot = fs.realpathSync(grant.workspaceDir);
  } catch {
    // Keep configured root when not yet resolved.
  }
  const candidate = isRelative ? path.resolve(resolvedRoot, expanded) : path.resolve(expanded);
  if (isRelative) {
    const rel = relativeWithin(resolvedRoot, candidate, { realpath: false });
    if (rel) {
      const parentDir = path.posix.dirname(rel);
      if (parentDir !== "." && !hasNoSymlinkSegmentsSync(resolvedRoot, parentDir)) {
        return false;
      }
    }
  }
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return false;
    }
    const real = fs.realpathSync(candidate);
    if (isRelative) {
      if (real !== candidate) {
        return false;
      }
    } else {
      const relFromConfigured = relativeWithin(grant.workspaceDir, candidate, { realpath: false });
      if (relFromConfigured) {
        const parentDir = path.posix.dirname(relFromConfigured);
        if (parentDir !== "." && !hasNoSymlinkSegmentsSync(resolvedRoot, parentDir)) {
          return false;
        }
        if (real !== path.resolve(resolvedRoot, ...relFromConfigured.split("/"))) {
          return false;
        }
      } else if (real !== candidate) {
        return false;
      }
    }
    return grant.allowedPaths.has(real);
  } catch {
    return false;
  }
}

function isAllowedWorkspaceReadFileToolCall(grant: InboundReadGrant, params: unknown): boolean {
  if (grant.allowedWorkspaceFiles.size === 0 || !params || typeof params !== "object" || Array.isArray(params)) {
    return false;
  }
  const record = params as Record<string, unknown>;
  // Never allow Memory Space reads through the attachment exception.
  if (record.memorySpace !== undefined) {
    return false;
  }
  const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
  if (!workspaceId) {
    return false;
  }
  const allowedFiles = grant.allowedWorkspaceFiles.get(workspaceId);
  const wsRoot = grant.workspaceRoots.get(workspaceId);
  if (!allowedFiles || !wsRoot || allowedFiles.size === 0) {
    return false;
  }
  if (typeof record.path !== "string") {
    return false;
  }
  const relPath = normalizeSafeRelativeWorkspacePath(record.path);
  if (!relPath) {
    return false;
  }
  let combined = relPath;
  if (record.basePath !== undefined) {
    if (typeof record.basePath !== "string") {
      return false;
    }
    const trimmedBase = record.basePath.trim();
    if (trimmedBase) {
      const safeBase = normalizeSafeRelativeWorkspacePath(trimmedBase);
      if (!safeBase) {
        return false;
      }
      combined = `${safeBase}/${relPath}`;
    }
  }
  const normalized = path.posix.normalize(combined);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return false;
  }
  const parentDir = path.posix.dirname(normalized);
  if (parentDir !== "." && !hasNoSymlinkSegmentsSync(wsRoot, parentDir)) {
    return false;
  }
  const candidate = path.resolve(wsRoot, ...normalized.split("/"));
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return false;
    }
    const real = fs.realpathSync(candidate);
    if (real !== candidate || !relativeWithin(wsRoot, real, { realpath: false })) {
      return false;
    }
    return allowedFiles.has(real);
  } catch {
    return false;
  }
}

/**
 * Narrow fail-closed exception: an outside turn may invoke `read` (or
 * `workspace_read_file` for a verified workspace attachment) ONLY on an exact
 * file the door recorded as an attachment on this running turn's own inbound
 * message. Never matches neighbouring files, `~/.ssh/...`, traversals,
 * symlinks, Memory Spaces, or attachments from earlier/other messages.
 */
function isAllowedInboundAttachmentRead(ctx: OutsideTurnGateContext): boolean {
  const tool = normalizeToolName(ctx.toolName);
  if (tool !== "read" && tool !== "workspace_read_file") {
    return false;
  }
  const id = ctx.runId?.trim();
  if (!id) {
    return false;
  }
  const grant = heldInboundReadGrants.get(id);
  if (!grant) {
    return false;
  }
  return tool === "read"
    ? isAllowedReadToolCall(grant, ctx.params)
    : isAllowedWorkspaceReadFileToolCall(grant, ctx.params);
}

export type OutsideTurnGateVerdict =
  | { allowed: true }
  | { allowed: false; code: typeof OUTSIDE_TURN_ERROR_CODE; reason: string };

/** Pure. Whether `toolName` is on the outside-turn allowlist. */
export function isToolAllowedOnOutsideTurn(toolName: string): boolean {
  return OUTSIDE_TURN_ALLOWLIST.has(normalizeToolName(toolName));
}

/**
 * Pure. Whether a resolved turn origin carries the owner flag for the dispatch
 * gate: positively operator-originated (`turnIsInside`: not unreadable, not a
 * door default, not unverified), or a direct phone call from the operator's own
 * number (`origin === "phone" && ownerPhoneTurn === true && passedOn === false`,
 * which keeps owner tools while `turnIsInside` stays false so the paired
 * computer and coding harnesses remain refused; Frank, 24 Nov 2026), and not
 * marked `sessionRefused` (e.g. a hosted, group, or contact chat).
 */
export function turnOriginHasOwnerFlag(turn: TurnOrigin | undefined): boolean {
  if (
    turn === undefined ||
    turn.sessionRefused === true ||
    turn.unreadable === true ||
    turn.unverifiedReason !== undefined
  ) {
    return false;
  }
  return turnIsInside(turn) || (turn.origin === "phone" && turn.ownerPhoneTurn === true && turn.passedOn === false);
}

/**
 * Whether `agentId` is positively known to be jailed/sandboxed right now.
 * Sticky `public_agent_marks` never bypass the gate: an unjailed agent's
 * outside turns get the outside allowlist like any other local agent.
 * Fails closed (`false`) on unknown/unreadable state so a broken config read
 * can never skip the gate for `main`.
 */
function isSandboxedAgent(ctx: Pick<OutsideTurnGateContext, "agentId" | "sessionKey" | "sandboxed">): boolean {
  if (ctx.sandboxed === true) {
    return true;
  }
  if (ctx.sandboxed === false) {
    return false;
  }
  const agentId = ctx.agentId?.trim();
  if (!agentId) {
    return false;
  }
  return readAgentJailStatus(agentId, { sessionKey: ctx.sessionKey }) === "jailed";
}

/**
 * THE ONE OUTSIDE-TURN TEST (T-1207 / T-1209): whether a turn lacks the owner
 * flag and is therefore outside. Shared by `checkOutsideTurnToolCall`,
 * `sessions_*` fences (`sessions-access.ts`), and the team-chat outside-turn
 * fence (`team-chat/target.ts`), including failing closed (`true`) when a
 * `runId` has no held origin.
 */
export function isOutsideTurnForGate(
  ctx: Pick<OutsideTurnGateContext, "ownerAuthorized" | "turnOrigin" | "runId" | "useContext">,
): boolean {
  if (ctx.ownerAuthorized === true) {
    return false;
  }
  if (ctx.turnOrigin !== undefined) {
    return !turnOriginHasOwnerFlag(ctx.turnOrigin);
  }
  if (ctx.runId !== undefined) {
    return !turnOriginHasOwnerFlag(readRunTurnOrigin(ctx.runId));
  }
  if (ctx.useContext !== undefined) {
    return ctx.useContext.outside !== false;
  }
  return true;
}

/**
 * Why a refused dispatch's turn read as outside, for its log line: the turn's origin (or that no turn was held) and the
 * marks that made it outside. Identifiers and enum values only, never message content.
 */
export function describeOutsideTurnRefusal(
  ctx: Pick<OutsideTurnGateContext, "turnOrigin" | "runId" | "useContext">,
): string {
  const source =
    ctx.turnOrigin !== undefined
      ? "turn"
      : ctx.runId !== undefined
        ? "run"
        : ctx.useContext !== undefined
          ? "context"
          : "none";
  // A run this process holds no turn for reads as outside at the gate (`readRunTurnOrigin`); say so rather than
  // printing the empty origin that stands in for it.
  const turn =
    ctx.turnOrigin !== undefined
      ? ctx.turnOrigin
      : ctx.runId !== undefined
        ? readHeldRunTurnOrigin(ctx.runId)
        : undefined;
  if (turn === undefined) {
    return ctx.runId !== undefined || ctx.useContext === undefined
      ? `source=${source} heldTurn=false`
      : `source=${source} useContextOutside=${ctx.useContext.outside !== false}`;
  }
  const marks = [
    `origin=${turn.origin ?? "none"}`,
    ...(turn.unverifiedReason ? [`unverified=${turn.unverifiedReason}`] : []),
    ...(turn.sessionRefused ? ["sessionRefused=true"] : []),
    ...(turn.unreadable ? ["unreadable=true"] : []),
    ...(turn.doorDefault ? ["doorDefault=true"] : []),
    ...(turn.passedOn ? ["passedOn=true"] : []),
  ];
  return `source=${source} ${marks.join(" ")}`;
}

/**
 * Decide whether a single tool dispatch may proceed.
 */
export function checkOutsideTurnToolCall(ctx: OutsideTurnGateContext): OutsideTurnGateVerdict {
  const explicitTurn =
    ctx.turnOrigin !== undefined ? ctx.turnOrigin : ctx.runId !== undefined ? readRunTurnOrigin(ctx.runId) : undefined;
  // A turn a trusted contact's message started runs no tool at all (`agents/team-chat/trusted-contact.ts`): it is in one
  // of the operator's own chats, with that chat's history in front of the agent, which only answers the operator there.
  // Asked before every other rule.
  if (explicitTurn?.origin === "trusted") {
    return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
  }
  if (isToolAllowedOnOutsideTurn(ctx.toolName)) {
    return { allowed: true };
  }
  if (explicitTurn?.origin === "api" || explicitTurn?.origin === "hook") {
    if (isAllowedInboundAttachmentRead(ctx)) {
      return { allowed: true };
    }
    return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: OUTSIDE_TURN_REFUSAL_MESSAGE };
  }
  if (isSandboxedAgent(ctx)) {
    return { allowed: true };
  }
  if (ctx.agentId && isEngramAgentId(ctx.agentId)) {
    return { allowed: true };
  }
  if (!isOutsideTurnForGate(ctx) || isAllowedInboundAttachmentRead(ctx)) {
    return { allowed: true };
  }
  const ownerNote = ctx.runId ? ownerSetupNote(ctx.sessionKey) : "";
  return { allowed: false, code: OUTSIDE_TURN_ERROR_CODE, reason: ownerNote || OUTSIDE_TURN_REFUSAL_MESSAGE };
}
