import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExecToolDetails } from "../bash-tools.exec-types.js";
import type { ConfirmFacts } from "./confirm-facts.js";
import type { TargetFacts } from "./target-facts.js";
import type { TokenRefusal } from "./tokens.js";
import type { ExecConfirmClass, UnresolvedOperand } from "./types.js";

/**
 * The confirm-required result: what exec answers, instead of running, the
 * first time a command hits a confirm class. One lead sentence and the facts
 * as JSON, so the agent reads the targets, the checklist and the token the
 * same way every time.
 */

/** How many targets the result lists in full; the rest are counted. */
const LISTED_TARGETS = 25;

/** Plain text check for commands that may run on another machine or inside a container. */
const REMOTE_EXEC_RE = /\b(?:ssh|(?:docker|podman|kubectl)\b[^\n;|&]*\s+exec)\b/u;
const LOCAL_ONLY_NOTICE =
  "Part of this command may run on another machine or in a container, and what is said about folders below was looked up on Arc's own machine only.";
const NOT_FOUND_LOCALLY = "not found on Arc's own machine; may exist where the command runs";

const TOKEN_REFUSAL_WORDS: Readonly<Record<TokenRefusal, string>> = {
  "unknown-or-used": "that token is unknown or was already used; a token works once",
  expired: "that token expired; a token lasts about two minutes",
  "other-run": "that token was issued to another run",
  "other-command": "that token was issued for a different command",
  "other-cwd": "that token was issued for a different working directory",
  "other-computer": "that token was issued for a different computer",
  "other-class": "that token was issued for a different kind of command",
  "targets-changed": "the targets changed since that token was issued, so check them again",
};

export type ConfirmRequiredTarget = {
  operand: string;
  path: string;
  exists?: boolean;
  /** Shown instead of `exists: false` when the command may run on another machine or in a container. */
  localLookup?: string;
  type?: string;
  symlinkTo?: string;
  resolvesTo?: string;
  /** Present when the delete removes something other than `path` (a link followed by a trailing /). */
  removes?: string;
  inWorkspace: boolean;
  fromPattern?: string;
  contents?: TargetFacts["contents"];
  git?: TargetFacts["git"];
};

export type ConfirmRequiredPayload = {
  status: "confirm-required";
  class: ExecConfirmClass["id"];
  classLabel: string;
  command: string;
  cwd: string;
  /** Present when the command's text names `ssh` or a container `exec`. */
  localLookupNote?: string;
  targets: ConfirmRequiredTarget[];
  moreTargets?: number;
  unresolved: UnresolvedOperand[];
  /** A target outside the workspace or one that could not be resolved: look twice. */
  extraCare: boolean;
  tokenNotAccepted?: string;
  checklist: readonly string[];
  confirm: { token: string; expiresAtMs: number; expiresInSeconds: number; how: string };
};

/** A plain direct write to a permission file that did not run until confirmed once (`agents/confirm/`). */
export type PermissionFileWritePayload = {
  status: "confirm-required";
  class: "permission-file-write";
  classLabel: string;
  command: string;
  cwd: string;
  label: string;
  target: string;
  tokenNotAccepted?: string;
  confirm: { token: string; expiresAtMs: number; expiresInSeconds: number; how: string };
};

function describeTarget(target: TargetFacts, remote: boolean): ConfirmRequiredTarget {
  return {
    operand: target.operand,
    path: target.path,
    ...(target.exists ? { exists: true } : remote ? { localLookup: NOT_FOUND_LOCALLY } : { exists: false }),
    ...(target.kind ? { type: target.kind } : {}),
    ...(target.symlink ? { symlinkTo: target.symlink.destination } : {}),
    ...(target.symlink?.resolves ? { resolvesTo: target.symlink.resolves } : {}),
    ...(target.removes !== target.path ? { removes: target.removes } : {}),
    inWorkspace: target.inWorkspace,
    ...(target.pattern ? { fromPattern: target.pattern } : {}),
    ...(target.contents ? { contents: target.contents } : {}),
    ...(target.git ? { git: target.git } : {}),
  };
}

export function buildConfirmRequiredPayload(params: {
  cls: ExecConfirmClass;
  label: string;
  command: string;
  cwd: string;
  facts: ConfirmFacts;
  token: string;
  expiresAtMs: number;
  now: number;
  refusal?: TokenRefusal;
}): ConfirmRequiredPayload {
  const { token } = params;
  const listed = params.facts.targets.slice(0, LISTED_TARGETS);
  const more = params.facts.targets.length - listed.length;
  const remote = REMOTE_EXEC_RE.test(params.command);
  return {
    status: "confirm-required",
    class: params.cls.id,
    classLabel: params.label,
    command: params.command,
    cwd: params.cwd,
    ...(remote ? { localLookupNote: LOCAL_ONLY_NOTICE } : {}),
    targets: listed.map((target) => describeTarget(target, remote)),
    ...(more > 0 ? { moreTargets: more } : {}),
    unresolved: params.facts.unresolved,
    extraCare: params.facts.extraCare,
    ...(params.refusal ? { tokenNotAccepted: TOKEN_REFUSAL_WORDS[params.refusal] } : {}),
    checklist: params.cls.checklist,
    confirm: {
      token,
      expiresAtMs: params.expiresAtMs,
      expiresInSeconds: Math.max(0, Math.round((params.expiresAtMs - params.now) / 1000)),
      how: "Run exec again with exactly the same command and workdir, confirm set to this token and reason set to why it is needed. It works once, in this run only.",
    },
  };
}

/**
 * With no target listed, the lead says why in words, so an empty list never
 * stands alone (mai, 18 Dec 2026: three plain deletes answered `targets: []`,
 * the reasons only in the JSON below).
 */
function noTargetsListed(payload: ConfirmRequiredPayload): string {
  if (payload.targets.length > 0) {
    return "";
  }
  const reasons = [
    ...new Set(payload.unresolved.map((entry) => `${entry.operand.replace(/\s+/gu, " ")}: ${entry.reason}`)),
  ];
  return reasons.length > 0
    ? ` No target is listed, because ${reasons.join("; ")}.`
    : " No target is listed: the delete names no path the guard could read, so check the command itself.";
}

/**
 * The one form of a held command's answer: a lead line, then the facts as JSON to the end. The chat reads it to show
 * the command as held (`extractStoppedCommand` in `ui/src/lib/tool-refusal-reason.ts`).
 */
function heldCommandResult(
  payload: ConfirmRequiredPayload | PermissionFileWritePayload,
  leadEnd = "",
): AgentToolResult<ExecToolDetails> {
  const remoteNote = "localLookupNote" in payload && payload.localLookupNote ? ` ${payload.localLookupNote}` : "";
  const lead =
    `This is a ${payload.classLabel}, so it did not run and nobody was asked.${remoteNote} ` +
    "Check the facts below, then confirm it yourself or change the command." +
    leadEnd;
  return {
    content: [{ type: "text", text: `${lead}\n${JSON.stringify(payload, null, 2)}` }],
    details: payload,
  };
}

export function buildConfirmRequiredResult(payload: ConfirmRequiredPayload): AgentToolResult<ExecToolDetails> {
  return heldCommandResult(payload, noTargetsListed(payload));
}

export function buildPermissionFileWriteResult(payload: PermissionFileWritePayload): AgentToolResult<ExecToolDetails> {
  return heldCommandResult(payload);
}
