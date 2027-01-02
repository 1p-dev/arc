/**
 * `run_notice:{<id>}` references for running a command on a paired computer
 * through `exec` (`host: "node"`, Sidekick `shell.run`) without ever exposing
 * the one-use callback URL to the model, transcript, command line or process
 * list.
 *
 * Mirrors how `vault:{<id>}` travels over Sidekick's existing `vault.substitute`
 * wire field (`bash-tools.exec-node-shell-vault.ts`), reusing the same
 * macOS/Linux POSIX-shell fail-closed platform gate (`v4.0.78`), with two
 * tighter bounds:
 * - Only allowed in `env` values, never in `command`: putting a resolved URL in
 *   `command` would put it on a child command line and in `ps`.
 * - Resolved only for an active, unrevoked, unexpired `session_notice` endpoint
 *   whose target is the calling `sessionKey` itself, so one session can never
 *   resolve another session's notice or any other kind of webhook endpoint.
 */

import {
  declaresVaultSubstitute,
  isUnsupportedVaultShellName,
  isWindowsNodeShell,
} from "../agents/bash-tools.exec-node-shell-vault.js";
import { PlatformRefusalError } from "../agents/tools/tool-refusal.js";
import { getPublicBaseUrl } from "../flowdown/runtime/capabilities.js";
import { SIDEKICK_VAULT_SUBSTITUTE_CAP } from "../infra/sidekick-contract.js";
import { getEndpointById, type WebhookEndpoint } from "../infra/webhook-endpoints.js";
import { platformOf } from "../machines/platform.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { SESSION_NOTICE_KIND, sessionNoticeTarget } from "./mint.js";
import { formatRunNoticeRef, RUN_NOTICE_ENDPOINT_ID_RE } from "./remote-url-file.js";

export { formatRunNoticeRef };

/** Matches any `run_notice:{...}` token (valid, whitespace-padded or malformed) so malformed tokens fail closed too. */
const RUN_NOTICE_REF_TOKEN_RE = /run_notice:\{([^}]*)\}/gu;
const NOTICE_URL_RE = /^https?:\/\/[^\s]+$/;

export type RunNoticeRefToken = {
  token: string;
  id: string;
  valid: boolean;
};

export type NodeShellRunNoticeSecrets = {
  /** Resolved endpoint ids, for result metadata. Never URLs or slugs. */
  noticeIds: string[];
  /** Literal `run_notice:{id}` token to resolved URL, for Sidekick's `secrets` wire field. */
  substitutions: Record<string, string>;
  /** Exact values (full URL and endpoint slug) to scrub from command output. */
  values: string[];
  /** Drop the substitution map once it is on the wire. */
  forget: () => void;
};

export type ResolveRunNoticeRefDeps = {
  now: () => number;
  getEndpointById: (id: string) => WebhookEndpoint | null;
  publicBaseUrl: () => string | null;
};

const DEFAULT_DEPS: ResolveRunNoticeRefDeps = {
  now: Date.now,
  getEndpointById,
  publicBaseUrl: getPublicBaseUrl,
};

/** Finds every `run_notice:{...}` token in `text`, marking whether its inner id is a valid endpoint id. */
export function findRunNoticeReferences(text: string): RunNoticeRefToken[] {
  if (!text || !text.includes("run_notice:{")) {
    return [];
  }
  const found: RunNoticeRefToken[] = [];
  for (const match of text.matchAll(RUN_NOTICE_REF_TOKEN_RE)) {
    const token = match[0];
    const id = match[1] ?? "";
    found.push({ token, id, valid: RUN_NOTICE_ENDPOINT_ID_RE.test(id) });
  }
  return found;
}

/**
 * Refuses any `run_notice:{...}` token in `command`, on every host: a resolved
 * URL in a command string would appear on a command line and in `ps`.
 */
export function describeRunNoticeReferencesInCommand(command: string): string | null {
  const [first] = findRunNoticeReferences(command);
  if (!first) {
    return null;
  }
  const example = first.valid ? first.token : "run_notice:{<id>}"; // secret-scan-ok: placeholder ref syntax in refusal text
  return (
    `exec denied: never put a run_notice reference (${first.token}) in command, because the resolved URL would appear on a command line or in a process list. ` +
    `On a macOS or Linux paired computer (host: "node"), pass it in env instead (for example env: { RUN_NOTICE_URL: "${example}" }) and post without putting the URL on a command line. ` +
    "On this installation's own machine, hand the run the private file path that run_notice returned."
  );
}

/**
 * Refuses `run_notice:{...}` tokens in `env` on hosts that cannot substitute
 * them (gateway, sandbox, or a non-Sidekick `system.run` node).
 */
export function describeRunNoticeReferencesInEnv(env: Record<string, string> | undefined): string | null {
  if (!env) {
    return null;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      continue;
    }
    const [first] = findRunNoticeReferences(value);
    if (!first) {
      continue;
    }
    return (
      `exec denied: run_notice references in env are only resolved on a macOS or Linux paired Sidekick computer (host: "node"), so '${key}' would reach the command as literal text. ` +
      "On this installation's own machine, hand the run the private file path that run_notice returned instead (for example RUN_ON_NOTIFY_URL_FILE=<path>, or pipe < <path> into ssh)."
    );
  }
  return null;
}

function collectEnvReferences(env: Record<string, string> | undefined): RunNoticeRefToken[] {
  if (!env) {
    return [];
  }
  const refs: RunNoticeRefToken[] = [];
  for (const value of Object.values(env)) {
    if (typeof value === "string") {
      refs.push(...findRunNoticeReferences(value));
    }
  }
  return refs;
}

/**
 * Resolves `run_notice:{<id>}` references in `env` for a Sidekick `shell.run`
 * call, enforcing the same macOS/Linux POSIX-shell gate as Vault references,
 * `vault.substitute`, session ownership, endpoint kind, revocation and expiry.
 * Returns `null` when `env` carries no run_notice refs.
 */
export function prepareNodeShellRunNoticeSecrets(
  params: {
    node: NodeListNode;
    command: string;
    env?: Record<string, string>;
    shell?: string;
    sessionKey?: string;
  },
  deps: ResolveRunNoticeRefDeps = DEFAULT_DEPS,
): NodeShellRunNoticeSecrets | null {
  // Defence in depth: command-position references are also refused at `createExecTool`.
  const commandRefusal = describeRunNoticeReferencesInCommand(params.command);
  if (commandRefusal) {
    throw new PlatformRefusalError(commandRefusal);
  }
  const refs = collectEnvReferences(params.env);
  if (refs.length === 0) {
    return null;
  }
  const computer = resolveShownDeviceName(params.node) ?? params.node.nodeId;
  if (isWindowsNodeShell(params.node)) {
    throw new PlatformRefusalError(
      `exec denied: run_notice references in env are not supported on ${computer} (Windows). ` +
        'Run the command on a macOS or Linux paired computer, or on this installation\'s own machine (host="gateway") using the notice file path.',
    );
  }
  if (isUnsupportedVaultShellName(params.shell)) {
    throw new PlatformRefusalError(
      `exec denied: run_notice references in env are not supported with shell "${params.shell?.trim()}" on ${computer}. ` +
        'Run the command in bash, zsh, or sh on a macOS or Linux paired computer, or on this installation\'s own machine (host="gateway") using the notice file path.',
    );
  }
  const platform = platformOf(params.node.platform);
  if (platform !== "macos" && platform !== "linux") {
    throw new PlatformRefusalError(
      `exec denied: run_notice references in env are only supported on macOS and Linux paired computers, and ${computer} did not report a macOS or Linux platform. ` +
        'Run the command on a macOS or Linux paired computer, or on this installation\'s own machine (host="gateway") using the notice file path.',
    );
  }
  if (!declaresVaultSubstitute(params.node)) {
    throw new PlatformRefusalError(
      `exec denied: ${computer} does not offer secret substitution (${SIDEKICK_VAULT_SUBSTITUTE_CAP}), so the run_notice reference would reach the command as literal text. ` +
        "Update Sidekick on that computer, or run the command on this installation's own machine with the notice file path.",
    );
  }
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    throw new PlatformRefusalError("exec denied: a run_notice reference requires a session.");
  }
  const callerSlot = sessionKey.toLowerCase();
  const now = deps.now();
  const base = deps.publicBaseUrl();
  const substitutions: Record<string, string> = {};
  const scrubValues = new Set<string>();
  const noticeIds: string[] = [];
  const seenIds = new Set<string>();

  for (const ref of refs) {
    if (!ref.valid) {
      throw new PlatformRefusalError(
        `exec denied: ${ref.token} is not an active run_notice for this session. Mint a new notice with run_notice.`,
      );
    }
    if (seenIds.has(ref.id)) {
      continue;
    }
    const endpoint = deps.getEndpointById(ref.id);
    const target = endpoint ? sessionNoticeTarget(endpoint)?.trim().toLowerCase() : undefined;
    const active = Boolean(
      endpoint &&
      endpoint.kind === SESSION_NOTICE_KIND &&
      endpoint.revokedAt === null &&
      (endpoint.expiresAt === null || endpoint.expiresAt > now) &&
      target === callerSlot,
    );
    if (!active || !endpoint) {
      // Uniform refusal whether missing, spent, expired, revoked, wrong kind or another session's.
      throw new PlatformRefusalError(
        `exec denied: ${ref.token} is not an active run_notice for this session (it may be spent, expired, revoked, or belong to another session). Mint a new notice with run_notice.`,
      );
    }
    if (!base) {
      throw new PlatformRefusalError(
        "exec denied: this installation has no public URL (PLAYER_ONE_PUBLIC_URL), so the run_notice URL cannot be resolved. Tell the operator.",
      );
    }
    const url = `${base.replace(/\/+$/, "")}/webhooks/${encodeURIComponent(endpoint.name)}`;
    if (!NOTICE_URL_RE.test(url)) {
      throw new PlatformRefusalError(
        "exec denied: this installation's public URL is not a valid HTTP(S) address, so the run_notice URL cannot be resolved. Tell the operator.",
      );
    }
    substitutions[ref.token] = url;
    scrubValues.add(url);
    if (endpoint.name) {
      scrubValues.add(endpoint.name);
    }
    noticeIds.push(ref.id);
    seenIds.add(ref.id);
  }

  return {
    noticeIds,
    substitutions,
    values: [...scrubValues],
    forget: () => {
      for (const key of Object.keys(substitutions)) {
        delete substitutions[key];
      }
    },
  };
}
