import crypto from "node:crypto";
import fs from "node:fs";
import { isPermissionMode, programNameOf, type PermissionMode } from "../canon/exec-permission-modes.js";
import { resolveConfigHomeFile } from "../canon/paths.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { expandHomePrefix } from "./home-dir.js";
import { writeTextFileAtomicSync } from "./json-file.js";
import { requestJsonlSocket } from "./jsonl-socket.js";
export * from "./exec-approvals-analysis.js";
export * from "./exec-approvals-allowlist.js";

export type ExecHost = "sandbox" | "gateway" | "node";
export type ExecSecurity = "deny" | "allowlist" | "full";
export type ExecAsk = "off" | "on-miss" | "always";

export function normalizeExecHost(value?: string | null): ExecHost | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "sandbox" || normalized === "gateway" || normalized === "node") {
    return normalized;
  }
  return null;
}

export function normalizeExecSecurity(value?: string | null): ExecSecurity | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "deny" || normalized === "allowlist" || normalized === "full") {
    return normalized;
  }
  return null;
}

export function normalizeExecAsk(value?: string | null): ExecAsk | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "off" || normalized === "on-miss" || normalized === "always") {
    return normalized;
  }
  return null;
}

export type SystemRunApprovalBinding = {
  argv: string[];
  cwd: string | null;
  agentId: string | null;
  sessionKey: string | null;
  envHash: string | null;
};

export type SystemRunApprovalFileOperand = {
  argvIndex: number;
  path: string;
  sha256: string;
};

export type SystemRunApprovalPlan = {
  argv: string[];
  cwd: string | null;
  commandText: string;
  commandPreview?: string | null;
  agentId: string | null;
  sessionKey: string | null;
  mutableFileOperand?: SystemRunApprovalFileOperand | null;
};

/** What a card that asks to use a provider's limit reset shows beside its sentence (`providers` action=use_reset). */
export type ExecApprovalLimitReset = {
  /** The provider's id. */
  provider: string;
  /** The account as the operator knows it. */
  account: string;
  plan?: string;
  /** The provider's own name for the reset. */
  reset?: string;
  left: number;
  /** How many resets the account has in all. */
  count: number;
  /** The account is behind a router, which may switch it off and on for a moment to lift its pause. */
  behindRouter: boolean;
  /** The windows it refills, as last read; empty when the provider doesn't say. `resetAt`: when one refills by itself. */
  windows: Array<{ label: string; usedPercent: number; resetAt?: number; accountWide?: false; blocked?: true }>;
  /** Epoch ms, like every time here. */
  expiresAt?: number;
  /** Why the agent asks. */
  reason: string;
};

/** What came of a card that asked to use a limit reset, on the chat entry that follows it. */
export type LimitResetCardOutcome = "used" | "not_used" | "unknown" | "declined" | "expired";

/**
 * What a card that asks to turn a switched-off provider or account back on shows in place of its sentence
 * (`agents/tools/provider-turn-on-card.ts`). It names accounts, so it is for the operator's card alone.
 */
export type ExecApprovalTurnOn = {
  target: "provider" | "account" | "both";
  /** The provider's id, and its name as the Accounts page has it. */
  provider: string;
  providerName: string;
  /** The account as the operator knows it. */
  account: string;
  /** What was saved while it stayed off. */
  saved: "key" | "sign_in";
  /** What the card says after its question, shown as it is: what was saved, and that nothing can bill, if so. */
  body: string;
  /** The accounts that can add to a bill, one line each: the account, and the words after its colon. */
  bills: Array<{ account: string; how: string }>;
};

/**
 * What came of a card that asked to turn something back on, on the chat entry that follows it.
 * `already_on`: somebody turned it on while the card waited. `on_account_still_off`: on, but the account is still off under "Use in Arc". `not_turned_on`: a yes that was
 * refused or undone, so nothing is on. `unknown`: it may be on, and Arc
 * couldn't read it or only a part is. `restarted`: Arc restarted before an answer.
 */
export type TurnOnCardOutcome =
  | "turned_on"
  | "already_on"
  | "on_account_still_off"
  | "kept_off"
  | "not_turned_on"
  | "unknown"
  | "expired"
  | "restarted";

/** Why a yes turned nothing on. */
export type TurnOnCardReason = "missing" | "billing_changed" | "changed" | "failed";

export type ExecApprovalRequestPayload = {
  command: string;
  commandPreview?: string | null;
  commandArgv?: string[];
  // Optional UI-safe env key preview for approval prompts.
  envKeys?: string[];
  systemRunBinding?: SystemRunApprovalBinding | null;
  systemRunPlan?: SystemRunApprovalPlan | null;
  cwd?: string | null;
  nodeId?: string | null;
  host?: string | null;
  security?: string | null;
  ask?: string | null;
  agentId?: string | null;
  resolvedPath?: string | null;
  /**
   * Whether an "always allow" answer would leave a standing allowlist entry.
   * The gateway decides it once, here, so a card can never offer a standing
   * answer the approval path then declines to write.
   */
  alwaysAllowPersists?: boolean | null;
  /** Every program the command needs that is not allowed yet, which the card's question names. */
  programs?: string[] | null;
  /**
   * A recursive forced delete the agent has already confirmed, asked about as
   * a delete ("Can Nova delete build/?"), with Always like any other command.
   */
  recursiveForceDelete?: boolean | null;
  /** What that delete would remove, read off the rendered command. */
  deleteTargets?: string[] | null;
  /** The agent's permission mode when the card was raised, which the card's link draws. */
  permissionMode?: string | null;
  /**
   * A take-on card (`agents/tools/policy/take-on-card.ts`): the card shows the
   * whole command open from the start, and its approve stays off until the
   * operator has seen it. Only ever true when the request said so.
   */
  openCommand?: boolean | null;
  /** A take-on card that asks to use a limit reset: what the card draws. The sentence in `command` says it all too. */
  limitReset?: ExecApprovalLimitReset | null;
  /** A take-on card that only the operator may approve directly in Arc, never through an app. */
  operatorOnly?: boolean | null;
  /** A take-on card that asks to turn a provider or account back on: what the card draws. `command` says it all too. */
  turnOn?: ExecApprovalTurnOn | null;
  sessionKey?: string | null;
  turnSourceChannel?: string | null;
  turnSourceTo?: string | null;
  turnSourceAccountId?: string | null;
  turnSourceThreadId?: string | number | null;
  /**
   * The turn that raised it was the operator's own, by the one owner-authority
   * verdict the run already holds (`senderIsOwner`). Only then does the
   * question go into that chat with buttons (exec-approval-chat.ts); who may
   * press one is checked again, on its own, when it is pressed.
   */
  turnSourceOwner?: boolean | null;
  /**
   * The chat the card is raised in when it is not `sessionKey`'s: the
   * operator's chat that started a teammate whose own run has nobody to ask
   * (`agents/exec-approval-lead.ts`). `sessionKey` stays the run's, for the
   * binding, the follow-up and the audit.
   */
  askSessionKey?: string | null;
};

export type ExecApprovalRequest = {
  id: string;
  request: ExecApprovalRequestPayload;
  createdAtMs: number;
  expiresAtMs: number;
};

export type ExecApprovalResolved = {
  id: string;
  decision: ExecApprovalDecision;
  resolvedBy?: string | null;
  ts: number;
  request?: ExecApprovalRequest["request"];
};

export type ExecApprovalsDefaults = {
  security?: ExecSecurity;
  ask?: ExecAsk;
  askFallback?: ExecSecurity;
  autoAllowSkills?: boolean;
};

/**
 * The permission mode stored beside the gate's settings: the site default in
 * `defaults`, an agent's own in `agents.<id>` (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md). Kept out of `ExecApprovalsDefaults` so the
 * resolved `Required<>` settings every gate reads stay exactly as they were.
 */
export type ExecApprovalsModeField = {
  mode?: PermissionMode;
};

export type ExecAllowlistEntry = {
  id?: string;
  pattern: string;
  /** The operator blocked this program on the Permissions tab: it never runs. */
  blocked?: boolean;
  lastUsedAt?: number;
  lastResolvedPath?: string;
};

export type ExecApprovalsAgent = ExecApprovalsDefaults &
  ExecApprovalsModeField & {
    allowlist?: ExecAllowlistEntry[];
  };

/** Which mode an agent runs under, and whether it is its own or the site default. */
export type ExecPermissionModeResolution = { mode: PermissionMode; source: "agent" | "site" };

export type ExecApprovalsFile = {
  version: 1;
  socket?: {
    path?: string;
    token?: string;
  };
  defaults?: ExecApprovalsDefaults & ExecApprovalsModeField;
  agents?: Record<string, ExecApprovalsAgent>;
};

export type ExecApprovalsSnapshot = {
  path: string;
  exists: boolean;
  raw: string | null;
  file: ExecApprovalsFile;
  hash: string;
};

export type ExecApprovalsResolved = {
  path: string;
  socketPath: string;
  token: string;
  defaults: Required<ExecApprovalsDefaults>;
  agent: Required<ExecApprovalsDefaults>;
  /** The agent's permission mode, or null before the permission-modes migration stamped one. */
  permission: ExecPermissionModeResolution | null;
  allowlist: ExecAllowlistEntry[];
  file: ExecApprovalsFile;
};

// Keep CLI + runtime defaults in sync.
// How long an approval card can be answered. Two minutes was shorter than the
// walk back to the desk: on mai five cards went up in three minutes and ten of
// an earlier day's fifteen expired unanswered at 120 s. Five minutes (operator
// ruling 2026-09-18). This is THE number: the agent-side window and the RPC
// wait that must outlast it are derived from it in bash-tools.exec-runtime.ts.
export const DEFAULT_EXEC_APPROVAL_TIMEOUT_MS = 300_000;

const DEFAULT_SECURITY: ExecSecurity = "deny";
const DEFAULT_ASK: ExecAsk = "on-miss";
const DEFAULT_ASK_FALLBACK: ExecSecurity = "deny";
const DEFAULT_AUTO_ALLOW_SKILLS = false;
/** Under the config home (`canon/paths.ts`), where they were once a literal `~/.1p`. */
const APPROVALS_SOCKET_NAME = "exec-approvals.sock";
const APPROVALS_FILE_NAME = "exec-approvals.json";

function hashExecApprovalsRaw(raw: string | null): string {
  return crypto
    .createHash("sha256")
    .update(raw ?? "")
    .digest("hex");
}

type HomeOptions = { env?: NodeJS.ProcessEnv; homedir?: () => string };

/**
 * The approvals file, under the config home. `env` and `homedir` resolve another
 * home than this process's, as the file tools' path policy does.
 */
export function resolveExecApprovalsPath(opts: HomeOptions = {}): string {
  return resolveConfigHomeFile(APPROVALS_FILE_NAME, opts.env, opts.homedir);
}

export function resolveExecApprovalsSocketPath(opts: HomeOptions = {}): string {
  return resolveConfigHomeFile(APPROVALS_SOCKET_NAME, opts.env, opts.homedir);
}

function normalizeAllowlistPattern(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed.toLowerCase() : null;
}

function mergeLegacyAgent(current: ExecApprovalsAgent, legacy: ExecApprovalsAgent): ExecApprovalsAgent {
  const allowlist: ExecAllowlistEntry[] = [];
  const seen = new Set<string>();
  const pushEntry = (entry: ExecAllowlistEntry) => {
    const key = normalizeAllowlistPattern(entry.pattern);
    if (!key || seen.has(key)) {
      return;
    }
    seen.add(key);
    allowlist.push(entry);
  };
  for (const entry of current.allowlist ?? []) {
    pushEntry(entry);
  }
  for (const entry of legacy.allowlist ?? []) {
    pushEntry(entry);
  }

  return {
    security: current.security ?? legacy.security,
    ask: current.ask ?? legacy.ask,
    askFallback: current.askFallback ?? legacy.askFallback,
    autoAllowSkills: current.autoAllowSkills ?? legacy.autoAllowSkills,
    mode: current.mode ?? legacy.mode,
    allowlist: allowlist.length > 0 ? allowlist : undefined,
  };
}

// Coerce legacy/corrupted allowlists into `ExecAllowlistEntry[]` before we spread
// entries to add ids (spreading strings creates {"0":"l","1":"s",...}).
function coerceAllowlistEntries(allowlist: unknown): ExecAllowlistEntry[] | undefined {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return Array.isArray(allowlist) ? (allowlist as ExecAllowlistEntry[]) : undefined;
  }
  let changed = false;
  const result: ExecAllowlistEntry[] = [];
  for (const item of allowlist) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        result.push({ pattern: trimmed });
        changed = true;
      } else {
        changed = true; // dropped empty string
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const pattern = (item as { pattern?: unknown }).pattern;
      if (typeof pattern === "string" && pattern.trim().length > 0) {
        result.push(item as ExecAllowlistEntry);
      } else {
        changed = true; // dropped invalid entry
      }
    } else {
      changed = true; // dropped invalid entry
    }
  }
  return changed ? (result.length > 0 ? result : undefined) : (allowlist as ExecAllowlistEntry[]);
}

function ensureAllowlistIds(allowlist: ExecAllowlistEntry[] | undefined): ExecAllowlistEntry[] | undefined {
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return allowlist;
  }
  let changed = false;
  const next = allowlist.map((entry) => {
    if (entry.id) {
      return entry;
    }
    changed = true;
    return { ...entry, id: crypto.randomUUID() };
  });
  return changed ? next : allowlist;
}

/**
 * A blocked entry is kept as the bare program name it blocks (it blocks by
 * name however the program is invoked), and one that names no single program
 * (`*`, a glob) is dropped. This is rollback safety as much as tidiness: an
 * image from before modes does not know `blocked`, and its matcher would read
 * a path or `*` as an allow, while it skips an entry without a path.
 */
function storeBlockedByName(allowlist: ExecAllowlistEntry[] | undefined): ExecAllowlistEntry[] | undefined {
  if (!allowlist?.some((entry) => entry.blocked === true)) {
    return allowlist;
  }
  let changed = false;
  const result: ExecAllowlistEntry[] = [];
  for (const entry of allowlist) {
    if (entry.blocked !== true) {
      result.push(entry);
      continue;
    }
    const name = programNameOf(entry.pattern.trim());
    if (!name || /[*?[\]{}~]/u.test(name)) {
      changed = true;
      continue;
    }
    if (name !== entry.pattern) {
      changed = true;
      result.push({ ...entry, pattern: name });
      continue;
    }
    result.push(entry);
  }
  return changed ? (result.length > 0 ? result : undefined) : allowlist;
}

export function normalizeExecApprovals(file: ExecApprovalsFile): ExecApprovalsFile {
  const socketPath = file.socket?.path?.trim();
  const token = file.socket?.token?.trim();
  const agents = { ...file.agents };
  const legacyDefault = agents.default;
  if (legacyDefault) {
    const main = agents[DEFAULT_AGENT_ID];
    agents[DEFAULT_AGENT_ID] = main ? mergeLegacyAgent(main, legacyDefault) : legacyDefault;
    delete agents.default;
  }
  for (const [key, agent] of Object.entries(agents)) {
    const coerced = storeBlockedByName(coerceAllowlistEntries(agent.allowlist));
    const allowlist = ensureAllowlistIds(coerced);
    if (allowlist !== agent.allowlist) {
      agents[key] = { ...agent, allowlist };
    }
    // A mode this build does not know is dropped rather than guessed at: the
    // agent then follows the site default.
    if (agent.mode !== undefined && !isPermissionMode(agent.mode)) {
      const { mode: _unknown, ...rest } = agents[key] ?? agent;
      agents[key] = rest;
    }
  }
  const normalized: ExecApprovalsFile = {
    version: 1,
    socket: {
      path: socketPath && socketPath.length > 0 ? socketPath : undefined,
      token: token && token.length > 0 ? token : undefined,
    },
    defaults: {
      security: file.defaults?.security,
      ask: file.defaults?.ask,
      askFallback: file.defaults?.askFallback,
      autoAllowSkills: file.defaults?.autoAllowSkills,
      mode: isPermissionMode(file.defaults?.mode) ? file.defaults.mode : undefined,
    },
    agents,
  };
  return normalized;
}

/**
 * The permission mode an agent runs under: its own, else the site default,
 * else null. Null means the instance has not been through the
 * permission-modes migration, and every caller keeps the behaviour from
 * before modes existed.
 */
export function resolveExecPermissionMode(
  file: ExecApprovalsFile,
  agentId: string | undefined,
): ExecPermissionModeResolution | null {
  const own = file.agents?.[agentId ?? DEFAULT_AGENT_ID]?.mode;
  if (isPermissionMode(own)) {
    return { mode: own, source: "agent" };
  }
  const site = file.defaults?.mode;
  return isPermissionMode(site) ? { mode: site, source: "site" } : null;
}

export function mergeExecApprovalsSocketDefaults(params: {
  normalized: ExecApprovalsFile;
  current?: ExecApprovalsFile;
}): ExecApprovalsFile {
  const currentSocketPath = params.current?.socket?.path?.trim();
  const currentToken = params.current?.socket?.token?.trim();
  const socketPath = params.normalized.socket?.path?.trim() ?? currentSocketPath ?? resolveExecApprovalsSocketPath();
  const token = params.normalized.socket?.token?.trim() ?? currentToken ?? "";
  return {
    ...params.normalized,
    socket: {
      path: socketPath,
      token,
    },
  };
}

function generateToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function readExecApprovalsSnapshot(): ExecApprovalsSnapshot {
  const filePath = resolveExecApprovalsPath();
  if (!fs.existsSync(filePath)) {
    const file = normalizeExecApprovals({ version: 1, agents: {} });
    return {
      path: filePath,
      exists: false,
      raw: null,
      file,
      hash: hashExecApprovalsRaw(null),
    };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed: ExecApprovalsFile | null = null;
  try {
    parsed = JSON.parse(raw) as ExecApprovalsFile;
  } catch {
    parsed = null;
  }
  const file =
    parsed?.version === 1 ? normalizeExecApprovals(parsed) : normalizeExecApprovals({ version: 1, agents: {} });
  return {
    path: filePath,
    exists: true,
    raw,
    file,
    hash: hashExecApprovalsRaw(raw),
  };
}

export function loadExecApprovals(): ExecApprovalsFile {
  const filePath = resolveExecApprovalsPath();
  try {
    if (!fs.existsSync(filePath)) {
      return normalizeExecApprovals({ version: 1, agents: {} });
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as ExecApprovalsFile;
    if (parsed?.version !== 1) {
      return normalizeExecApprovals({ version: 1, agents: {} });
    }
    return normalizeExecApprovals(parsed);
  } catch {
    return normalizeExecApprovals({ version: 1, agents: {} });
  }
}

function serializeExecApprovals(file: ExecApprovalsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The bytes on disk, or null when the file is absent or cannot be read. */
function readExecApprovalsRaw(): string | null {
  try {
    return fs.readFileSync(resolveExecApprovalsPath(), "utf8");
  } catch {
    return null;
  }
}

/**
 * Drop the retired `lastUsedCommand` from every allowlist entry that still
 * carries it.
 *
 * A file written before the 2026-09-08 ruling holds the raw command line on
 * each used entry, and it must not survive: the next write of that file loses
 * it. The drop lives on the WRITE path and deliberately not in
 * `normalizeExecApprovals`, because every reader normalises and
 * `ensureExecApprovals` writes whenever the normalised bytes differ from the
 * bytes on disk. Normalising it away would therefore make `exec.approvals.get`
 * rewrite a legacy file merely by reading it, which is the very thing the
 * 0.3.204 fix below stopped. Here, a read of a legacy file still compares
 * equal and leaves it alone, and the first real write cleans it.
 */
function dropRetiredCommandText(file: ExecApprovalsFile): ExecApprovalsFile {
  const agents = file.agents;
  if (!agents) {
    return file;
  }
  let changed = false;
  const next: Record<string, ExecApprovalsAgent> = {};
  for (const [key, agent] of Object.entries(agents)) {
    const allowlist = agent.allowlist;
    if (!Array.isArray(allowlist) || !allowlist.some((entry) => entry && "lastUsedCommand" in entry)) {
      next[key] = agent;
      continue;
    }
    changed = true;
    next[key] = {
      ...agent,
      allowlist: allowlist.map((entry) => {
        const stripped = { ...entry } as ExecAllowlistEntry & { lastUsedCommand?: unknown };
        delete stripped.lastUsedCommand;
        return stripped as ExecAllowlistEntry;
      }),
    };
  }
  return changed ? { ...file, agents: next } : file;
}

/**
 * Written whole or not at all: a temp file beside it, renamed over it. The
 * file holds the permission modes, and a crash mid-write that left it empty
 * would read as "no mode", quietly undoing the migration. A symlinked file is
 * written through to its target, so the link stays.
 */
export function saveExecApprovals(file: ExecApprovalsFile) {
  const filePath = resolveExecApprovalsPath();
  let target = filePath;
  try {
    target = fs.realpathSync(filePath);
  } catch {
    // Not there yet: written where it resolves.
  }
  writeTextFileAtomicSync(target, serializeExecApprovals(dropRetiredCommandText(file)), { mode: 0o600 });
}

/**
 * Make sure the approvals file exists and is normalised, and leave it ALONE
 * when it already is.
 *
 * Every reader goes through here, `exec.approvals.get` included, so an
 * unconditional save made a read indistinguishable from a policy write: the
 * file's mtime moved on each call, and a hygiene census that watches this file
 * for "did anything write an exec policy" answered yes for its own reading.
 * The bytes we would write are compared with the bytes on disk and the write
 * is skipped when they match, so the same file gives the same answer however
 * many times it is read. A file that is absent, unreadable, malformed or not
 * yet normalised, or that has no socket path or token, is still written.
 */
export function ensureExecApprovals(): ExecApprovalsFile {
  const loaded = loadExecApprovals();
  const next = normalizeExecApprovals(loaded);
  const socketPath = next.socket?.path?.trim();
  const token = next.socket?.token?.trim();
  const updated: ExecApprovalsFile = {
    ...next,
    socket: {
      path: socketPath && socketPath.length > 0 ? socketPath : resolveExecApprovalsSocketPath(),
      token: token && token.length > 0 ? token : generateToken(),
    },
  };
  if (readExecApprovalsRaw() !== serializeExecApprovals(updated)) {
    saveExecApprovals(updated);
  }
  return updated;
}

function normalizeSecurity(value: ExecSecurity | undefined, fallback: ExecSecurity): ExecSecurity {
  if (value === "allowlist" || value === "full" || value === "deny") {
    return value;
  }
  return fallback;
}

function normalizeAsk(value: ExecAsk | undefined, fallback: ExecAsk): ExecAsk {
  if (value === "always" || value === "off" || value === "on-miss") {
    return value;
  }
  return fallback;
}

export type ExecApprovalsDefaultOverrides = {
  security?: ExecSecurity;
  ask?: ExecAsk;
  askFallback?: ExecSecurity;
  autoAllowSkills?: boolean;
};

export function resolveExecApprovals(
  agentId?: string,
  overrides?: ExecApprovalsDefaultOverrides,
): ExecApprovalsResolved {
  const file = ensureExecApprovals();
  return resolveExecApprovalsFromFile({
    file,
    agentId,
    overrides,
    path: resolveExecApprovalsPath(),
    socketPath: expandHomePrefix(file.socket?.path ?? resolveExecApprovalsSocketPath()),
    token: file.socket?.token ?? "",
  });
}

export function resolveExecApprovalsFromFile(params: {
  file: ExecApprovalsFile;
  agentId?: string;
  overrides?: ExecApprovalsDefaultOverrides;
  path?: string;
  socketPath?: string;
  token?: string;
}): ExecApprovalsResolved {
  const file = normalizeExecApprovals(params.file);
  const defaults = file.defaults ?? {};
  const agentKey = params.agentId ?? DEFAULT_AGENT_ID;
  const agent = file.agents?.[agentKey] ?? {};
  const wildcard = file.agents?.["*"] ?? {};
  const fallbackSecurity = params.overrides?.security ?? DEFAULT_SECURITY;
  const fallbackAsk = params.overrides?.ask ?? DEFAULT_ASK;
  const fallbackAskFallback = params.overrides?.askFallback ?? DEFAULT_ASK_FALLBACK;
  const fallbackAutoAllowSkills = params.overrides?.autoAllowSkills ?? DEFAULT_AUTO_ALLOW_SKILLS;
  const resolvedDefaults: Required<ExecApprovalsDefaults> = {
    security: normalizeSecurity(defaults.security, fallbackSecurity),
    ask: normalizeAsk(defaults.ask, fallbackAsk),
    askFallback: normalizeSecurity(defaults.askFallback ?? fallbackAskFallback, fallbackAskFallback),
    autoAllowSkills: Boolean(defaults.autoAllowSkills ?? fallbackAutoAllowSkills),
  };
  const resolvedAgent: Required<ExecApprovalsDefaults> = {
    security: normalizeSecurity(
      agent.security ?? wildcard.security ?? resolvedDefaults.security,
      resolvedDefaults.security,
    ),
    ask: normalizeAsk(agent.ask ?? wildcard.ask ?? resolvedDefaults.ask, resolvedDefaults.ask),
    askFallback: normalizeSecurity(
      agent.askFallback ?? wildcard.askFallback ?? resolvedDefaults.askFallback,
      resolvedDefaults.askFallback,
    ),
    autoAllowSkills: Boolean(agent.autoAllowSkills ?? wildcard.autoAllowSkills ?? resolvedDefaults.autoAllowSkills),
  };
  const allowlist = [
    ...(Array.isArray(wildcard.allowlist) ? wildcard.allowlist : []),
    ...(Array.isArray(agent.allowlist) ? agent.allowlist : []),
  ];
  return {
    path: params.path ?? resolveExecApprovalsPath(),
    socketPath: expandHomePrefix(params.socketPath ?? file.socket?.path ?? resolveExecApprovalsSocketPath()),
    token: params.token ?? file.socket?.token ?? "",
    defaults: resolvedDefaults,
    agent: resolvedAgent,
    permission: resolveExecPermissionMode(file, agentKey),
    allowlist,
    file,
  };
}

export function requiresExecApproval(params: {
  ask: ExecAsk;
  security: ExecSecurity;
  analysisOk: boolean;
  allowlistSatisfied: boolean;
}): boolean {
  return (
    params.ask === "always" ||
    (params.ask === "on-miss" && params.security === "allowlist" && (!params.analysisOk || !params.allowlistSatisfied))
  );
}

/**
 * Stamp the matching allowlist entry with the time of use.
 *
 * The raw command line is deliberately NOT recorded. This entry used to carry
 * `lastUsedCommand`, the command exactly as the agent wrote it; nothing ever
 * read it, and the operator's ruling of 2026-09-08 (decision 3 of
 * `private-repo/1p/plans/exec-approvals/sections/05-learn-mode.md`) stops the write, because this file
 * is about to hold learned patterns and must never carry raw command text.
 * Anything that genuinely needs to show a command line goes through
 * `renderExecApprovalCommandText`, which redacts it, and shows it rather than
 * storing it.
 */
export function recordAllowlistUse(
  approvals: ExecApprovalsFile,
  agentId: string | undefined,
  entry: ExecAllowlistEntry,
  resolvedPath?: string,
) {
  const target = agentId ?? DEFAULT_AGENT_ID;
  const agents = approvals.agents ?? {};
  const existing = agents[target] ?? {};
  const allowlist = Array.isArray(existing.allowlist) ? existing.allowlist : [];
  const nextAllowlist = allowlist.map((item) =>
    item.pattern === entry.pattern
      ? {
          ...item,
          id: item.id ?? crypto.randomUUID(),
          lastUsedAt: Date.now(),
          lastResolvedPath: resolvedPath,
        }
      : item,
  );
  agents[target] = { ...existing, allowlist: nextAllowlist };
  approvals.agents = agents;
  saveExecApprovals(approvals);
}

export function addAllowlistEntry(approvals: ExecApprovalsFile, agentId: string | undefined, pattern: string) {
  const target = agentId ?? DEFAULT_AGENT_ID;
  const agents = approvals.agents ?? {};
  const existing = agents[target] ?? {};
  const allowlist = Array.isArray(existing.allowlist) ? existing.allowlist : [];
  const trimmed = pattern.trim();
  if (!trimmed) {
    return;
  }
  if (allowlist.some((entry) => entry.pattern === trimmed)) {
    return;
  }
  allowlist.push({ id: crypto.randomUUID(), pattern: trimmed, lastUsedAt: Date.now() });
  agents[target] = { ...existing, allowlist };
  approvals.agents = agents;
  saveExecApprovals(approvals);
}

/**
 * Take one agent's entry out of the file: its permission mode, its security
 * and ask settings and its always-allow list. For a delete
 * (`agents/agent-record/remove.ts`): the entry is keyed by the agent's id and
 * read by that id alone, so one left behind is what the next agent of the id
 * is given, a wide mode and every command its predecessor was always allowed.
 *
 * Answers whether there was an entry. The match is exact, so the `*` entry
 * and other agents' entries stay, and a file with no entry for the id is not
 * written. A file that is absent or cannot be parsed reads as no entry, as it
 * does for every reader, and `ensureExecApprovals` rewrites such a file at its
 * next read.
 */
export function forgetExecApprovalsAgent(agentId: string): boolean {
  const file = loadExecApprovals();
  if (!file.agents || !Object.hasOwn(file.agents, agentId)) {
    return false;
  }
  const { [agentId]: _gone, ...agents } = file.agents;
  saveExecApprovals({ ...file, agents });
  return true;
}

/** The approvals file is on disk and this build cannot read it: it cannot be opened or parsed, or is not version 1. */
export class ExecApprovalsUnreadableError extends Error {
  constructor() {
    super("the exec approvals file cannot be read or parsed");
    this.name = "ExecApprovalsUnreadableError";
  }
}

/**
 * Keys of `agents` that are no one agent's own: `*`, which every agent reads;
 * `main`, the entry read when no agent is named; and `default`, that entry
 * under its older name, which every read merges into it.
 */
const SHARED_AGENT_KEYS: ReadonlySet<string> = new Set(["*", DEFAULT_AGENT_ID, "default"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The file as stored, before any normalising, or null when there is none.
 * Every reader takes a file it cannot parse as empty, and the next ensure
 * writes over it; a change of many entries must not be the write that does.
 */
function readStoredExecApprovals(): ExecApprovalsFile | null {
  let raw: string;
  try {
    raw = fs.readFileSync(resolveExecApprovalsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new ExecApprovalsUnreadableError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ExecApprovalsUnreadableError();
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) {
    throw new ExecApprovalsUnreadableError();
  }
  return parsed as ExecApprovalsFile;
}

function ownAgentEntries(file: ExecApprovalsFile | null): Array<[string, unknown]> {
  const agents: unknown = file?.agents;
  return isPlainRecord(agents) ? Object.entries(agents).filter(([key]) => !SHARED_AGENT_KEYS.has(key)) : [];
}

/**
 * The ids with an entry of their own in the file: not `*`, `main` or
 * `default`. Throws `ExecApprovalsUnreadableError` for a file that is there
 * and cannot be read.
 */
export function listExecApprovalsAgentIds(): string[] {
  return ownAgentEntries(readStoredExecApprovals()).map(([agentId]) => agentId);
}

/** An entry taken out, as a log line counts it: never the commands themselves. */
export type ForgottenExecApprovalsEntry = { agentId: string; hadMode: boolean; commands: number };

/**
 * Take out the entry of every agent `isGone` names, in one write, for the
 * one-time clear of what deleted agents left behind
 * (`migrations/2026-11-11-stranded-exec-approvals.ts`). Everything else is
 * written back as it was read, not normalised: the defaults, the socket, the
 * `*`, `main` and `default` entries and every other agent's entry. `isGone`
 * is asked about each id as the write is made. Nothing is written when
 * nothing goes, and a file that is there and cannot be read throws
 * `ExecApprovalsUnreadableError` and is not written over. A delete takes its
 * agent's entry with `forgetExecApprovalsAgent`.
 */
export function forgetExecApprovalsAgentsWhere(isGone: (agentId: string) => boolean): ForgottenExecApprovalsEntry[] {
  const file = readStoredExecApprovals();
  const forgotten: ForgottenExecApprovalsEntry[] = [];
  for (const [agentId, entry] of ownAgentEntries(file)) {
    if (!isGone(agentId)) {
      continue;
    }
    const allowlist = isPlainRecord(entry) ? entry.allowlist : undefined;
    forgotten.push({
      agentId,
      hadMode: isPlainRecord(entry) && entry.mode !== undefined,
      commands: Array.isArray(allowlist) ? allowlist.length : 0,
    });
  }
  if (!file || forgotten.length === 0) {
    return [];
  }
  const gone = new Set(forgotten.map(({ agentId }) => agentId));
  // Built from the entries, so a key such as `__proto__` stays a key and is
  // never assigned as an object's prototype.
  const agents = Object.fromEntries(Object.entries(file.agents ?? {}).filter(([key]) => !gone.has(key)));
  saveExecApprovals({ ...file, agents });
  return forgotten;
}

export function minSecurity(a: ExecSecurity, b: ExecSecurity): ExecSecurity {
  const order: Record<ExecSecurity, number> = { deny: 0, allowlist: 1, full: 2 };
  return order[a] <= order[b] ? a : b;
}

export function maxAsk(a: ExecAsk, b: ExecAsk): ExecAsk {
  const order: Record<ExecAsk, number> = { off: 0, "on-miss": 1, always: 2 };
  return order[a] >= order[b] ? a : b;
}

export type ExecApprovalDecision = "allow-once" | "allow-always" | "deny";

export async function requestExecApprovalViaSocket(params: {
  socketPath: string;
  token: string;
  request: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<ExecApprovalDecision | null> {
  const { socketPath, token, request } = params;
  if (!socketPath || !token) {
    return null;
  }
  const timeoutMs = params.timeoutMs ?? 15_000;
  const payload = JSON.stringify({
    type: "request",
    token,
    id: crypto.randomUUID(),
    request,
  });

  return await requestJsonlSocket({
    socketPath,
    payload,
    timeoutMs,
    accept: (value) => {
      const msg = value as { type?: string; decision?: ExecApprovalDecision };
      if (msg?.type === "decision" && msg.decision) {
        return msg.decision;
      }
      return undefined;
    },
  });
}
