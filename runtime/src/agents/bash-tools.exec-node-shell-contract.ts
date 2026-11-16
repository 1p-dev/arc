/**
 * The `shell.run` wire contract, as agreed in
 * `private-repo/1p/plans/sidekick/sections/05-full-access.md` ("Wire contract"), and the tolerant
 * parsing of what comes back.
 *
 * The companion is built to the same document in a separate repository, so this
 * module is deliberately the only place that knows the field names. Parsing is
 * tolerant in one direction only: a missing or malformed field becomes an
 * absence the result text can state honestly, never a substituted default that
 * would make the tool claim something the computer did not say.
 */

import { normalizeLegacySidekickErrorCode } from "../canon/legacy-names.js";

export const NODE_SHELL_MODE_REFUSED_CODE = "SIDEKICK_MODE_REFUSED";

export const NODE_SHELL_NAMES = ["pwsh", "powershell", "cmd", "bash", "zsh", "sh"] as const;
export type NodeShellName = (typeof NODE_SHELL_NAMES)[number];

export const NODE_SHELL_SESSION_STATES = ["new", "reused", "restarted-idle", "restarted-crash"] as const;
export type NodeShellSessionState = (typeof NODE_SHELL_SESSION_STATES)[number];

export type NodeShellRunMode = "run" | "start";

export type NodeShellRunParams = {
  runId: string;
  command: string;
  shellSessionKey: string;
  shell?: NodeShellName;
  mode?: NodeShellRunMode;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  secrets?: Record<string, string>;
  agentId?: string;
  sessionKey?: string;
};

export type NodeShellSession = {
  state?: NodeShellSessionState;
  idleTimeoutMs?: number;
  cwd?: string;
};

export type NodeShellError = {
  code?: string;
  message?: string;
  /**
   * The facts a refusal names, for acting on rather than reading: a busy
   * shell's `SIDEKICK_SHELL_BUSY` carries `{ runId, runningMs, mode }`. Absent
   * from a Sidekick that sends none, and nothing requires it.
   */
  details?: Record<string, unknown>;
};

export type NodeShellRunResult = {
  runId?: string;
  ok?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: { stdout: boolean; stderr: boolean };
  totalBytes: { stdout?: number; stderr?: number };
  computer: { name?: string; platform?: string; osVersion?: string };
  shell: { name?: string; version?: string };
  session: NodeShellSession;
  substitutedRefs: string[];
  error?: NodeShellError;
};

/**
 * `shell` is read here but not promised by the companion: `FULL-ACCESS.md`
 * documents the start reply as `{runId, started, session}`, while the finished
 * result carries `shell: {name, version}`. A companion that reports it at start
 * lets the streaming line name the shell straight away; one that does not
 * leaves it absent and the line says the shell is pending. Nothing is
 * substituted either way.
 */
export type NodeShellStartAck = {
  runId?: string;
  started: boolean;
  shell?: { name?: string; version?: string };
  session: NodeShellSession;
  error?: NodeShellError;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function parseError(value: unknown): NodeShellError | undefined {
  const obj = record(value);
  if (!obj) {
    return undefined;
  }
  // An Easy Rider build refuses under its old code prefix; it reads as the
  // Sidekick code it now is, so every check below sees one spelling.
  const raw = optionalText(obj.code);
  const code = raw === undefined ? undefined : normalizeLegacySidekickErrorCode(raw);
  const message = optionalText(obj.message);
  const details = record(obj.details);
  return code || message ? { code, message, ...(details ? { details } : {}) } : undefined;
}

function parseSession(value: unknown): NodeShellSession {
  const obj = record(value);
  if (!obj) {
    return {};
  }
  const state = NODE_SHELL_SESSION_STATES.find((candidate) => candidate === obj.state);
  return {
    state,
    idleTimeoutMs: count(obj.idleTimeoutMs),
    cwd: optionalText(obj.cwd),
  };
}

export function parseNodeShellRunResult(payload: unknown): NodeShellRunResult | null {
  const obj = record(payload);
  if (!obj) {
    return null;
  }
  const truncated = record(obj.truncated) ?? {};
  const totalBytes = record(obj.totalBytes) ?? {};
  const computer = record(obj.computer) ?? {};
  const shell = record(obj.shell) ?? {};
  const refs = Array.isArray(obj.substitutedRefs)
    ? obj.substitutedRefs.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    runId: optionalText(obj.runId),
    ok: typeof obj.ok === "boolean" ? obj.ok : undefined,
    exitCode: typeof obj.exitCode === "number" && Number.isFinite(obj.exitCode) ? obj.exitCode : null,
    timedOut: obj.timedOut === true,
    stdout: text(obj.stdout),
    stderr: text(obj.stderr),
    truncated: { stdout: truncated.stdout === true, stderr: truncated.stderr === true },
    totalBytes: { stdout: count(totalBytes.stdout), stderr: count(totalBytes.stderr) },
    computer: {
      name: optionalText(computer.name),
      platform: optionalText(computer.platform),
      osVersion: optionalText(computer.osVersion),
    },
    shell: { name: optionalText(shell.name), version: optionalText(shell.version) },
    session: parseSession(obj.session),
    substitutedRefs: refs,
    error: parseError(obj.error),
  };
}

export function parseNodeShellStartAck(payload: unknown): NodeShellStartAck | null {
  const obj = record(payload);
  if (!obj) {
    return null;
  }
  const shell = record(obj.shell);
  const shellName = optionalText(shell?.name);
  const shellVersion = optionalText(shell?.version);
  return {
    runId: optionalText(obj.runId),
    started: obj.started === true,
    ...(shellName || shellVersion ? { shell: { name: shellName, version: shellVersion } } : {}),
    session: parseSession(obj.session),
    error: parseError(obj.error),
  };
}

/**
 * A refusal the model must see word for word, not a failure to paraphrase.
 *
 * The companion answers `ok: true` whenever a run produced a result document,
 * so a command that exited 1 is still a successful invoke and belongs in the
 * ordinary result text. `ok: false` with a `SIDEKICK_*` code is the other thing
 * entirely: the run never happened, and the reason -- the wrong access mode,
 * a shell it does not have, a working directory it could not enter -- is the
 * whole answer. Those come back as the error, unchanged.
 */
export function nodeShellRefusal(error: NodeShellError | undefined, ok?: boolean): string | null {
  if (!error?.code?.startsWith("SIDEKICK_") || ok === true) {
    return null;
  }
  // Verbatim: the computer wrote this sentence for the model, and rewording a
  // refusal is how an agent ends up retrying something that will never work.
  return error.message?.trim() || error.code;
}

export function normalizeNodeShellName(value: unknown): NodeShellName | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return NODE_SHELL_NAMES.find((candidate) => candidate === normalized);
}
