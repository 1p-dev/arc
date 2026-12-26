import fs from "node:fs";
import path from "node:path";
import { configuredMessagingChannels, ownerEntriesForChannel } from "../auto-reply/owner-allow-from.js";
import { normalizeAnyChannelId } from "../channels/registry.js";
import type { PlayerOneConfig } from "../config/config.js";
import { listSessionEntriesPage } from "../config/sessions/store.js";
import { normalizeAccountId } from "../routing/session-key.js";
import { getSessionBindingService } from "./outbound/session-binding-service.js";

export type StoredThreadBindingChannel = "telegram" | "discord" | "matrix";

export type StoredThreadBindingSummary = {
  channel: StoredThreadBindingChannel;
  accountId: string;
  conversationId: string;
  targetSessionKey: string;
  targetKind: "subagent" | "acp";
  boundBy?: string;
  boundAt: number;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  isOwnerBound: boolean;
  /** True only when an owner is named for this channel and the recorded setter is someone else. */
  isKnownNonOwner: boolean;
  targetsMain: boolean;
  indefinite: boolean;
};

export type SessionExecOverrideSummary = {
  agentId: string;
  sessionKey: string;
  execHost?: string;
  execSecurity?: string;
  execAsk?: string;
  execNode?: string;
  loosened: boolean;
  updatedAt?: number;
};

function readJsonSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function classifyBindingOwner(params: {
  cfg: PlayerOneConfig;
  channel: StoredThreadBindingChannel;
  boundBy?: string;
  configuredChannels: readonly string[];
}): { isOwnerBound: boolean; isKnownNonOwner: boolean } {
  const raw = params.boundBy?.trim();
  if (!raw) {
    return { isOwnerBound: false, isKnownNonOwner: false };
  }
  if (raw.toLowerCase() === "system") {
    return { isOwnerBound: true, isKnownNonOwner: false };
  }
  const ownerIds = ownerEntriesForChannel({
    raw: params.cfg.commands?.ownerAllowFrom,
    providerId: params.channel,
    configuredChannels: params.configuredChannels,
    channelOf: (prefix) => {
      const resolved = normalizeAnyChannelId(prefix);
      if (resolved) {
        return resolved;
      }
      const lower = prefix.trim().toLowerCase();
      return lower === "matrix" || lower === "telegram" || lower === "discord" ? lower : null;
    },
  }).map((id) => id.trim().toLowerCase());
  if (ownerIds.length === 0) {
    return { isOwnerBound: false, isKnownNonOwner: false };
  }
  const isOwner = ownerIds.includes(raw.toLowerCase());
  return { isOwnerBound: isOwner, isKnownNonOwner: !isOwner };
}

function listMatrixBindingFiles(stateDir: string): string[] {
  const matrixDir = path.join(stateDir, "matrix");
  if (!fs.existsSync(matrixDir)) {
    return [];
  }
  const files: string[] = [];
  const MAX_DEPTH = 6;
  const MAX_FILES = 256;
  const walk = (dir: string, depth: number): void => {
    if (files.length >= MAX_FILES) {
      return;
    }
    const candidate = path.join(dir, "thread-bindings.json");
    if (fs.existsSync(candidate)) {
      files.push(candidate);
      if (files.length >= MAX_FILES) {
        return;
      }
    }
    if (depth >= MAX_DEPTH) {
      return;
    }
    let entries: fs.Dirent[] = [];
    try {
      // whole-scan: allowed because Matrix thread-bindings walk is bounded by MAX_DEPTH (6) and MAX_FILES (256) and only runs on explicit owner review/unbind calls.
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        return;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        continue;
      }
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(matrixDir, 0);
  return files;
}

function makeSummary(params: {
  cfg: PlayerOneConfig;
  configuredChannels: readonly string[];
  channel: StoredThreadBindingChannel;
  accountId: string;
  conversationId: string;
  targetSessionKey: string;
  targetKind: "subagent" | "acp";
  boundBy?: string;
  boundAt: number;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
}): StoredThreadBindingSummary {
  const boundBy = params.boundBy?.trim() || undefined;
  const ownership = classifyBindingOwner({
    cfg: params.cfg,
    channel: params.channel,
    boundBy,
    configuredChannels: params.configuredChannels,
  });
  return {
    channel: params.channel,
    accountId: params.accountId,
    conversationId: params.conversationId,
    targetSessionKey: params.targetSessionKey,
    targetKind: params.targetKind,
    ...(boundBy ? { boundBy } : {}),
    boundAt: params.boundAt,
    ...(typeof params.idleTimeoutMs === "number" ? { idleTimeoutMs: params.idleTimeoutMs } : {}),
    ...(typeof params.maxAgeMs === "number" ? { maxAgeMs: params.maxAgeMs } : {}),
    isOwnerBound: ownership.isOwnerBound,
    isKnownNonOwner: ownership.isKnownNonOwner,
    targetsMain: /^agent:[^:]+:main$/i.test(params.targetSessionKey.trim()),
    indefinite: params.idleTimeoutMs === 0 || params.maxAgeMs === 0,
  };
}

export function listStoredThreadBindings(params: {
  stateDir: string;
  cfg: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
}): StoredThreadBindingSummary[] {
  const { stateDir, cfg } = params;
  const configuredChannels = configuredMessagingChannels(cfg, params.env ?? process.env);
  const results: StoredThreadBindingSummary[] = [];

  // Telegram: <stateDir>/telegram/thread-bindings-<accountId>.json
  const telegramDir = path.join(stateDir, "telegram");
  if (fs.existsSync(telegramDir)) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(telegramDir);
    } catch {
      entries = [];
    }
    for (const file of entries) {
      if (!file.startsWith("thread-bindings-") || !file.endsWith(".json")) {
        continue;
      }
      const accountId = file.slice("thread-bindings-".length, -".json".length) || "default";
      const parsed = readJsonSafe(path.join(telegramDir, file)) as { bindings?: Array<Record<string, unknown>> } | null;
      if (!Array.isArray(parsed?.bindings)) {
        continue;
      }
      for (const row of parsed.bindings) {
        const conversationId = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
        const targetSessionKey = typeof row?.targetSessionKey === "string" ? row.targetSessionKey.trim() : "";
        if (!conversationId || !targetSessionKey) {
          continue;
        }
        results.push(
          makeSummary({
            cfg,
            configuredChannels,
            channel: "telegram",
            accountId,
            conversationId,
            targetSessionKey,
            targetKind: row.targetKind === "subagent" ? "subagent" : "acp",
            boundBy: typeof row.boundBy === "string" ? row.boundBy : undefined,
            boundAt: typeof row.boundAt === "number" ? row.boundAt : 0,
            idleTimeoutMs: typeof row.idleTimeoutMs === "number" ? row.idleTimeoutMs : undefined,
            maxAgeMs: typeof row.maxAgeMs === "number" ? row.maxAgeMs : undefined,
          }),
        );
      }
    }
  }

  // Discord: <stateDir>/discord/thread-bindings.json
  const discordPath = path.join(stateDir, "discord", "thread-bindings.json");
  if (fs.existsSync(discordPath)) {
    const parsed = readJsonSafe(discordPath) as { bindings?: Record<string, Record<string, unknown>> } | null;
    if (parsed?.bindings && typeof parsed.bindings === "object" && !Array.isArray(parsed.bindings)) {
      for (const [key, row] of Object.entries(parsed.bindings)) {
        if (!row || typeof row !== "object") {
          continue;
        }
        const conversationId =
          typeof row.threadId === "string" && row.threadId.trim() ? row.threadId.trim() : key.trim();
        const targetSessionKey =
          typeof row.targetSessionKey === "string"
            ? row.targetSessionKey.trim()
            : typeof row.sessionKey === "string"
              ? row.sessionKey.trim()
              : "";
        if (!conversationId || !targetSessionKey) {
          continue;
        }
        const accountId = typeof row.accountId === "string" && row.accountId.trim() ? row.accountId.trim() : "default";
        results.push(
          makeSummary({
            cfg,
            configuredChannels,
            channel: "discord",
            accountId,
            conversationId,
            targetSessionKey,
            targetKind: row.targetKind === "subagent" ? "subagent" : "acp",
            boundBy: typeof row.boundBy === "string" ? row.boundBy : undefined,
            boundAt: typeof row.boundAt === "number" ? row.boundAt : 0,
            idleTimeoutMs: typeof row.idleTimeoutMs === "number" ? row.idleTimeoutMs : undefined,
            maxAgeMs: typeof row.maxAgeMs === "number" ? row.maxAgeMs : undefined,
          }),
        );
      }
    }
  }

  // Matrix: <stateDir>/matrix/**/thread-bindings.json (depth <= 2)
  for (const filePath of listMatrixBindingFiles(stateDir)) {
    const parsed = readJsonSafe(filePath) as { bindings?: Array<Record<string, unknown>> } | null;
    if (!Array.isArray(parsed?.bindings)) {
      continue;
    }
    for (const row of parsed.bindings) {
      const conversationId = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
      const targetSessionKey = typeof row?.targetSessionKey === "string" ? row.targetSessionKey.trim() : "";
      if (!conversationId || !targetSessionKey) {
        continue;
      }
      const accountId = typeof row.accountId === "string" && row.accountId.trim() ? row.accountId.trim() : "default";
      results.push(
        makeSummary({
          cfg,
          configuredChannels,
          channel: "matrix",
          accountId,
          conversationId,
          targetSessionKey,
          targetKind: row.targetKind === "subagent" ? "subagent" : "acp",
          boundBy: typeof row.boundBy === "string" ? row.boundBy : undefined,
          boundAt: typeof row.boundAt === "number" ? row.boundAt : 0,
          idleTimeoutMs: typeof row.idleTimeoutMs === "number" ? row.idleTimeoutMs : undefined,
          maxAgeMs: typeof row.maxAgeMs === "number" ? row.maxAgeMs : undefined,
        }),
      );
    }
  }

  return results.toSorted((a, b) => b.boundAt - a.boundAt);
}

export async function unbindStoredThreadBinding(params: {
  stateDir: string;
  channel: StoredThreadBindingChannel;
  accountId?: string;
  conversationId: string;
}): Promise<{ removed: boolean }> {
  const { stateDir, channel } = params;
  const conversationId = params.conversationId.trim();
  const accountId = params.accountId?.trim() || "default";
  if (!conversationId) {
    return { removed: false };
  }
  let removed = false;

  // 1. Live in-memory unbind if the adapter is currently running
  try {
    const service = getSessionBindingService();
    const live = service.resolveByConversation({ channel, accountId, conversationId });
    if (live) {
      await service.unbind({ bindingId: live.bindingId, reason: "manual" });
      removed = true;
    }
  } catch {
    // Continue to on-disk cleanup even if adapter isn't loaded.
  }

  // 2. On-disk cleanup so pre-update ties are undone even when offline
  if (channel === "telegram") {
    const safeAccountId = normalizeAccountId(accountId);
    const filePath = path.join(stateDir, "telegram", `thread-bindings-${safeAccountId}.json`);
    const parsed = readJsonSafe(filePath) as { version?: number; bindings?: Array<Record<string, unknown>> } | null;
    if (Array.isArray(parsed?.bindings)) {
      const nextBindings = parsed.bindings.filter(
        (row) => (typeof row?.conversationId === "string" ? row.conversationId.trim() : "") !== conversationId,
      );
      if (nextBindings.length !== parsed.bindings.length) {
        writeJsonAtomic(filePath, { ...parsed, bindings: nextBindings });
        removed = true;
      }
    }
  } else if (channel === "discord") {
    const filePath = path.join(stateDir, "discord", "thread-bindings.json");
    const parsed = readJsonSafe(filePath) as {
      version?: number;
      bindings?: Record<string, Record<string, unknown>>;
    } | null;
    if (parsed?.bindings && typeof parsed.bindings === "object" && !Array.isArray(parsed.bindings)) {
      let changed = false;
      const nextBindings: Record<string, Record<string, unknown>> = {};
      for (const [key, row] of Object.entries(parsed.bindings)) {
        const rowThreadId = typeof row?.threadId === "string" ? row.threadId.trim() : key.trim();
        const rowAccountId =
          typeof row?.accountId === "string" && row.accountId.trim() ? row.accountId.trim() : "default";
        if (rowThreadId === conversationId && (!params.accountId || rowAccountId === accountId)) {
          changed = true;
          continue;
        }
        nextBindings[key] = row;
      }
      if (changed) {
        writeJsonAtomic(filePath, { ...parsed, bindings: nextBindings });
        removed = true;
      }
    }
  } else if (channel === "matrix") {
    for (const filePath of listMatrixBindingFiles(stateDir)) {
      const parsed = readJsonSafe(filePath) as { version?: number; bindings?: Array<Record<string, unknown>> } | null;
      if (!Array.isArray(parsed?.bindings)) {
        continue;
      }
      const nextBindings = parsed.bindings.filter((row) => {
        const rowConv = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
        const rowAcct = typeof row?.accountId === "string" && row.accountId.trim() ? row.accountId.trim() : "default";
        return !(rowConv === conversationId && (!params.accountId || rowAcct === accountId));
      });
      if (nextBindings.length !== parsed.bindings.length) {
        writeJsonAtomic(filePath, { ...parsed, bindings: nextBindings });
        removed = true;
      }
    }
  }

  return { removed };
}

const EXEC_OVERRIDE_PAGE_SIZE = 200;
const MAX_EXEC_OVERRIDE_SESSIONS_PER_AGENT = 5000;
const MAX_EXEC_OVERRIDE_AGENTS = 256;

function collectExecOverrideEntry(
  results: SessionExecOverrideSummary[],
  agentId: string,
  sessionKey: string,
  raw: unknown,
): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const row = raw as Record<string, unknown>;
  const execHost = typeof row.execHost === "string" && row.execHost.trim() ? row.execHost.trim() : undefined;
  const execSecurity =
    typeof row.execSecurity === "string" && row.execSecurity.trim() ? row.execSecurity.trim() : undefined;
  const execAsk = typeof row.execAsk === "string" && row.execAsk.trim() ? row.execAsk.trim() : undefined;
  const execNode = typeof row.execNode === "string" && row.execNode.trim() ? row.execNode.trim() : undefined;
  if (!execHost && !execSecurity && !execAsk && !execNode) {
    return;
  }
  const loosened =
    execSecurity === "full" ||
    execSecurity === "allowlist" ||
    execAsk === "off" ||
    execHost === "gateway" ||
    execHost === "node" ||
    Boolean(execNode);
  results.push({
    agentId,
    sessionKey,
    ...(execHost ? { execHost } : {}),
    ...(execSecurity ? { execSecurity } : {}),
    ...(execAsk ? { execAsk } : {}),
    ...(execNode ? { execNode } : {}),
    loosened,
    ...(typeof row.updatedAt === "number" ? { updatedAt: row.updatedAt } : {}),
  });
}

export function listSessionExecOverrides(params: { stateDir: string }): SessionExecOverrideSummary[] {
  const agentsDir = path.join(params.stateDir, "agents");
  if (!fs.existsSync(agentsDir)) {
    return [];
  }
  let agentDirs: fs.Dirent[] = [];
  try {
    // whole-scan: allowed because agents directory is bounded by configured agent count (capped at MAX_EXEC_OVERRIDE_AGENTS = 256) and runs only on explicit admin review RPC.
    agentDirs = fs.readdirSync(agentsDir, { withFileTypes: true }).slice(0, MAX_EXEC_OVERRIDE_AGENTS);
  } catch {
    return [];
  }
  const results: SessionExecOverrideSummary[] = [];
  const sharedDbPath = path.join(params.stateDir, "sessions.db");
  const hasSharedDb = fs.existsSync(sharedDbPath);
  for (const dir of agentDirs) {
    if (!dir.isDirectory()) {
      continue;
    }
    const agentId = dir.name;
    const sessionsDir = path.join(agentsDir, agentId, "sessions");
    const storePath = path.join(sessionsDir, "sessions.json");
    if (!fs.existsSync(storePath) && !hasSharedDb && !fs.existsSync(sessionsDir)) {
      continue;
    }
    let readFromDb = false;
    try {
      let offset = 0;
      while (offset < MAX_EXEC_OVERRIDE_SESSIONS_PER_AGENT) {
        const page = listSessionEntriesPage(storePath, {
          limit: EXEC_OVERRIDE_PAGE_SIZE,
          offset,
        });
        readFromDb = true;
        for (const { sessionKey, entry } of page.rows) {
          collectExecOverrideEntry(results, agentId, sessionKey, entry);
        }
        if (page.scanned < EXEC_OVERRIDE_PAGE_SIZE || page.scanned === 0) {
          break;
        }
        offset += page.scanned;
      }
    } catch {
      readFromDb = false;
    }
    if (!readFromDb) {
      const rawJson = readJsonSafe(storePath);
      if (rawJson && typeof rawJson === "object" && !Array.isArray(rawJson)) {
        for (const [sessionKey, raw] of Object.entries(rawJson as Record<string, unknown>)) {
          collectExecOverrideEntry(results, agentId, sessionKey, raw);
        }
      }
    }
  }
  return results.toSorted((a, b) => Number(b.loosened) - Number(a.loosened) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
