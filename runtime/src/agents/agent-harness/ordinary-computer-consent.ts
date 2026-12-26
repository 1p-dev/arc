/**
 * Operator consent for an ordinary trusted Arc agent (one without an
 * `agent_harness` row) to run on a paired Sidekick computer with a coding
 * harness that cannot enforce folder-only reach there (for example,
 * Antigravity CLI).
 *
 * Scoped to one `(agentId, nodeId)` pair: approving one agent on one paired
 * computer never grants access on another computer, and keying on Sidekick's
 * immutable `nodeId` prevents a computer rename or swap from inheriting an
 * earlier yes. The yes applies only to harnesses without a folder sandbox;
 * harnesses that enforce folder reach (such as Claude Code on Linux/macOS)
 * stay at `folder` reach on both start and resume.
 *
 * Stored as an atomic `0600` JSON file under the instance state directory
 * (`playerOneStatePath`), fail-closed on unreadable or corrupt content.
 * Written only after the operator approves a `harness-reach` permission card
 * (`reach-request.ts`) and removed on agent deletion, computer removal, or
 * operator revocation (`agent.harnessComputerConsent.revoke`).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";

const log = createSubsystemLogger("agent-harness");

const CONSENT_STORE_VERSION = 1;
const CONSENT_STORE_FILENAME = "ordinary-harness-computer-consent.json";

export type OrdinaryHarnessComputerConsentEntry = {
  agentId: string;
  nodeId: string;
  machine: string;
  approvedAt: string;
  approvedBy: string;
  requestId?: string;
};

type StoredConsentFile = {
  version: typeof CONSENT_STORE_VERSION;
  entries: Record<string, OrdinaryHarnessComputerConsentEntry>;
};

export function resolveOrdinaryHarnessComputerConsentPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolvePlayerOneStateDir(env), CONSENT_STORE_FILENAME);
}

/**
 * Whether running an ordinary trusted agent on `harness` on a paired computer
 * requires unsandboxed (`computer`) reach because the harness has no folder
 * sandbox. Harnesses that enforce folder reach (such as Claude Code) return
 * false and always remain at `folder` reach even if the pair was approved for
 * an unsandboxed harness.
 */
export function ordinaryHarnessNeedsComputerReach(harness: HarnessId): boolean {
  return !harnessDefinition(harness).reach.folder;
}

function consentKey(agentId: string, nodeId: string): string {
  return `${agentId}|${nodeId}`;
}

function normalizeNodeId(raw: string): string {
  return raw.trim();
}

function parseEntry(raw: unknown): OrdinaryHarnessComputerConsentEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawAgentId = typeof obj.agentId === "string" ? normalizeAgentId(obj.agentId) : "";
  const nodeId = typeof obj.nodeId === "string" ? normalizeNodeId(obj.nodeId) : "";
  const machine = typeof obj.machine === "string" ? obj.machine.trim() : "";
  const approvedAt = typeof obj.approvedAt === "string" ? obj.approvedAt.trim() : "";
  const approvedBy = typeof obj.approvedBy === "string" ? obj.approvedBy.trim() : "";
  const requestId = typeof obj.requestId === "string" && obj.requestId.trim() ? obj.requestId.trim() : undefined;
  if (!rawAgentId || !isValidAgentId(rawAgentId) || !nodeId || !machine || !approvedAt || !approvedBy) {
    return undefined;
  }
  return {
    agentId: rawAgentId,
    nodeId,
    machine,
    approvedAt,
    approvedBy,
    ...(requestId ? { requestId } : {}),
  };
}

function readConsentMap(
  filePath = resolveOrdinaryHarnessComputerConsentPath(),
): Map<string, OrdinaryHarnessComputerConsentEntry> {
  const result = new Map<string, OrdinaryHarnessComputerConsentEntry>();
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return result;
    }
    log.warn(`evt=ordinary_harness_computer_consent_unreadable file=${path.basename(filePath)} error=${String(err)}`);
    return result;
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== CONSENT_STORE_VERSION ||
      !parsed.entries ||
      typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    ) {
      log.warn(`evt=ordinary_harness_computer_consent_malformed file=${path.basename(filePath)}`);
      return result;
    }
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      const entry = parseEntry(value);
      if (!entry) {
        continue;
      }
      const expectedKey = consentKey(entry.agentId, entry.nodeId);
      if (key !== expectedKey) {
        continue;
      }
      result.set(expectedKey, entry);
    }
  } catch (err) {
    log.warn(`evt=ordinary_harness_computer_consent_parse_failed file=${path.basename(filePath)} error=${String(err)}`);
    return new Map();
  }
  return result;
}

function writeConsentMap(
  entries: Map<string, OrdinaryHarnessComputerConsentEntry>,
  filePath = resolveOrdinaryHarnessComputerConsentPath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sortedEntries: Record<string, OrdinaryHarnessComputerConsentEntry> = {};
  for (const key of [...entries.keys()].toSorted()) {
    const entry = entries.get(key);
    if (entry) {
      sortedEntries[key] = entry;
    }
  }
  const payload: StoredConsentFile = {
    version: CONSENT_STORE_VERSION,
    entries: sortedEntries,
  };
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

/** Whether the operator has approved `(agentId, nodeId)` for unsandboxed harness runs. Fails closed. */
export function hasOrdinaryHarnessComputerConsent(params: {
  agentId: string;
  nodeId: string;
  filePath?: string;
}): boolean {
  if (!isValidAgentId(params.agentId)) {
    return false;
  }
  const agentId = normalizeAgentId(params.agentId);
  const nodeId = normalizeNodeId(params.nodeId);
  if (!agentId || !nodeId) {
    return false;
  }
  return readConsentMap(params.filePath).has(consentKey(agentId, nodeId));
}

/**
 * Effective computer reach for an ordinary trusted agent on a paired computer:
 * returns `"computer"` only when `harness` lacks a folder sandbox AND the
 * operator has approved `(agentId, nodeId)`. Harnesses with a folder sandbox
 * always stay `"folder"`.
 */
export function resolveOrdinaryHarnessComputerReach(params: {
  agentId: string;
  nodeId: string;
  harness: HarnessId;
  filePath?: string;
}): "folder" | "computer" {
  if (!ordinaryHarnessNeedsComputerReach(params.harness)) {
    return "folder";
  }
  return hasOrdinaryHarnessComputerConsent(params) ? "computer" : "folder";
}

/** List recorded operator consents, optionally filtered by `agentId` and/or `nodeId`. */
export function listOrdinaryHarnessComputerConsents(
  filter?: { agentId?: string; nodeId?: string },
  filePath?: string,
): OrdinaryHarnessComputerConsentEntry[] {
  const rawAgent = filter?.agentId?.trim();
  if (rawAgent && !isValidAgentId(rawAgent)) {
    return [];
  }
  const wantAgent = rawAgent ? normalizeAgentId(rawAgent) : undefined;
  const wantNode = filter?.nodeId?.trim() ? normalizeNodeId(filter.nodeId) : undefined;
  return [...readConsentMap(filePath).values()]
    .filter((entry) => (!wantAgent || entry.agentId === wantAgent) && (!wantNode || entry.nodeId === wantNode))
    .toSorted((a, b) => a.agentId.localeCompare(b.agentId) || a.machine.localeCompare(b.machine));
}

/**
 * Record the operator's approval for `(agentId, nodeId)` and emit a structured
 * audit log line. Call only after the operator approves the permission card.
 */
export function grantOrdinaryHarnessComputerConsent(params: {
  agentId: string;
  nodeId: string;
  machine: string;
  approvedBy: string;
  requestId?: string;
  now?: Date;
  filePath?: string;
}): { entry: OrdinaryHarnessComputerConsentEntry; changed: boolean } {
  const agentId = normalizeAgentId(params.agentId);
  const nodeId = normalizeNodeId(params.nodeId);
  const machine = params.machine.trim();
  const approvedBy = params.approvedBy.trim() || "operator";
  if (!agentId || !isValidAgentId(agentId)) {
    throw new Error("A valid agentId is required to record computer consent.");
  }
  if (!nodeId || !machine) {
    throw new Error("A paired computer name and nodeId are required to record computer consent.");
  }
  const map = readConsentMap(params.filePath);
  const key = consentKey(agentId, nodeId);
  const existing = map.get(key);
  if (existing) {
    return { entry: existing, changed: false };
  }
  const entry: OrdinaryHarnessComputerConsentEntry = {
    agentId,
    nodeId,
    machine,
    approvedAt: (params.now ?? new Date()).toISOString(),
    approvedBy,
    ...(params.requestId?.trim() ? { requestId: params.requestId.trim() } : {}),
  };
  map.set(key, entry);
  writeConsentMap(map, params.filePath);
  log.info(
    `evt=ordinary_harness_computer_consent_granted agent=${agentId} machine=${machine} node=${nodeId} by=${approvedBy}${entry.requestId ? ` request=${entry.requestId}` : ""}`,
  );
  return { entry, changed: true };
}

/**
 * Revoke stored consent for one `(agentId, nodeId)` pair or for every computer
 * of `agentId` when `nodeId` is omitted. Returns the number of entries removed.
 */
export function revokeOrdinaryHarnessComputerConsent(params: {
  agentId: string;
  nodeId?: string;
  reason?: string;
  filePath?: string;
}): number {
  if (!isValidAgentId(params.agentId)) {
    return 0;
  }
  const agentId = normalizeAgentId(params.agentId);
  const nodeId = params.nodeId?.trim() ? normalizeNodeId(params.nodeId) : undefined;
  if (!agentId) {
    return 0;
  }
  const map = readConsentMap(params.filePath);
  let removed = 0;
  if (nodeId) {
    if (map.delete(consentKey(agentId, nodeId))) {
      removed = 1;
    }
  } else {
    for (const [key, entry] of map.entries()) {
      if (entry.agentId === agentId) {
        map.delete(key);
        removed += 1;
      }
    }
  }
  if (removed > 0) {
    writeConsentMap(map, params.filePath);
    log.info(
      `evt=ordinary_harness_computer_consent_revoked agent=${agentId}${nodeId ? ` node=${nodeId}` : " scope=all"} removed=${removed}${params.reason ? ` reason=${params.reason}` : ""}`,
    );
  }
  return removed;
}

/** Revoke all stored consents targeting a paired computer (called on computer removal, unpairing, or operator revocation). */
export function revokeOrdinaryHarnessComputerConsentForComputer(params: {
  nodeId: string;
  reason?: string;
  stateDir?: string;
  filePath?: string;
}): number {
  const nodeId = normalizeNodeId(params.nodeId);
  if (!nodeId) {
    return 0;
  }
  const filePath =
    params.filePath ?? (params.stateDir ? path.join(params.stateDir, CONSENT_STORE_FILENAME) : undefined);
  const map = readConsentMap(filePath);
  let removed = 0;
  for (const [key, entry] of map.entries()) {
    if (entry.nodeId === nodeId) {
      map.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) {
    writeConsentMap(map, filePath);
    log.info(
      `evt=ordinary_harness_computer_consent_revoked_computer node=${nodeId} removed=${removed}${params.reason ? ` reason=${params.reason}` : ""}`,
    );
  }
  return removed;
}

/** Emit a structured audit log line when an ordinary agent starts unsandboxed on an approved paired computer. */
export function logOrdinaryHarnessComputerStart(params: {
  agentId: string;
  harness: HarnessId;
  machine: string;
  nodeId: string;
  sessionKey?: string;
}): void {
  const agentId = normalizeAgentId(params.agentId);
  log.info(
    `evt=ordinary_harness_computer_start agent=${agentId} harness=${params.harness} machine=${params.machine} node=${params.nodeId}${params.sessionKey ? ` session=${params.sessionKey}` : ""}`,
  );
}
