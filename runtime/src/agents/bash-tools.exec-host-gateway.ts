import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { describeProgram, PERMISSION_APPROVAL_WINDOW_MS, programNameOf } from "../canon/exec-permission-modes.js";
import { expectExecApprovalFollowupTurn, stopExecApprovalChatTyping } from "../infra/exec-approval-chat-typing.js";
import { renderExecApprovalCommandText } from "../infra/exec-approval-command-display.js";
import { execApprovalDeleteTargets } from "../infra/exec-approval-reply.js";
import {
  addAllowlistEntry,
  analyzeCompleteShellCommand,
  analyzeShellCommand,
  type ExecAllowlistEntry,
  type ExecAsk,
  type ExecCommandAnalysis,
  type ExecCommandSegment,
  type ExecSecurity,
  evaluateCompleteShellAllowlist,
  evaluateShellAllowlist,
  judgeShellStateSegment,
  matchBlockedProgram,
  planAllowAlways,
  recordAllowlistUse,
  resolveApprovalAuditCandidatePath,
  resolvePolicyTargetResolution,
  requiresExecApproval,
  writesFileByRedirect,
} from "../infra/exec-approvals.js";
import { describeInterpreterInlineEval, detectInterpreterInlineEvalArgv } from "../infra/exec-inline-eval.js";
import { detectCommandObfuscation } from "../infra/exec-obfuscation-detect.js";
import { detectGatewayDiagnosticsAccess, detectProcessInspection } from "../infra/exec-process-inspection-detect.js";
import type { SafeBinProfile } from "../infra/exec-safe-bin-policy.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import { logInfo } from "../logger.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { checkAgentExecProcessInspection, findVaultReferenceOccurrences } from "../vault/agent-exec-use.js";
import { markBackgrounded, resolveSessionRetainMs } from "./bash-process-registry.js";
import {
  type ExecApprovalGrant,
  describeAllowAlwaysOffer,
  renderApprovedRunOutput,
} from "./bash-tools.exec-approval-followup.js";
import {
  buildExecApprovalRequesterContext,
  buildExecApprovalTurnSourceContext,
  registerExecApprovalRequestForHostOrThrow,
} from "./bash-tools.exec-approval-request.js";
import {
  buildDefaultExecApprovalRequestArgs,
  buildExecApprovalFollowupTarget,
  buildExecApprovalPendingToolResult,
  buildUnattendedApprovalRefusal,
  createExecApprovalDecisionState,
  createAndRegisterDefaultExecApprovalRequest,
  describeAskGates,
  resolveApprovalDecisionOrUndefined,
  resolveExecHostApprovalContext,
  sendExecApprovalFollowupResult,
} from "./bash-tools.exec-host-shared.js";
import { createApprovalSlug, runExecProcess } from "./bash-tools.exec-runtime.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import {
  describeExpandedVaultReferenceRefusal,
  isPlayerOneVaultExecutable,
} from "./bash-tools.exec-vault-expanded-refs.js";
import { runExecConfirmGate, type ConfirmedRun } from "./exec-confirm/gate.js";
import { recordConfirmedRun } from "./exec-confirm/record.js";
import { buildConfirmRequiredResult } from "./exec-confirm/result.js";
import { maskableSecrets } from "./tool-result-mask/secrets.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

export type ProcessGatewayAllowlistParams = {
  command: string;
  platform?: NodeJS.Platform;
  workdir: string;
  env: Record<string, string>;
  requestedEnv?: Record<string, string>;
  pty: boolean;
  timeoutSec?: number;
  defaultTimeoutSec: number;
  security: ExecSecurity;
  ask: ExecAsk;
  safeBins: Set<string>;
  safeBinProfiles: Readonly<Record<string, SafeBinProfile>>;
  strictInlineEval?: boolean;
  agentId?: string;
  sessionKey?: string;
  /** The origin of the turn that started the command. */
  origin?: MessageOrigin;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  /** The turn was the operator's own: a card may go into its chat (exec-approval-chat.ts). */
  turnSourceOwner?: boolean;
  scopeKey?: string;
  warnings: string[];
  notifySessionKey?: string;
  approvalRunningNoticeMs: number;
  maxOutput: number;
  pendingMaxOutput: number;
  /** exec's `outputFile`, already resolved inside the workspace: an approved run saves stdout there too. */
  outputFile?: string;
  trustedSafeBinDirs?: ReadonlySet<string>;
  /**
   * Somebody can answer an approval prompt for this run. Absent means nobody
   * can, and a gate that would have asked refuses by name instead of raising a
   * card that expires unanswered (`ExecToolDefaults.attended`).
   */
  attended?: boolean;
  /**
   * For a run nobody can answer: the operator's chat to raise the card in
   * instead, when this run is a teammate that chat started
   * (`exec-approval-lead.ts`). Asked only when a gate would ask.
   */
  askLeadChat?: () => string | undefined;
  waitForApproval?: boolean;
  /** Prepare isolated execution after an asynchronous approval, before process spawn. */
  prepareApprovedExecution?: () => Promise<{
    execCommand: string;
    env: Record<string, string>;
  }>;
  /** Immutable refs were parsed from an explicit player-one-vault command. */
  vaultReferenceUse?: boolean;
  /** The command will be wrapped by player-one-vault and the binding must open before spawn. */
  vaultBindingUse?: boolean;
  /** A strict connected-tool command whose Vault item access is checked before spawn. */
  vaultConnectionUse?: boolean;
  /**
   * The agent's workspaces (its own and, in a project session, the
   * project's), for the agent-confirm gate's facts and its symlink stop.
   */
  workspaceRoots?: readonly string[];
  /** This run, which a confirmation token is bound to (`exec-confirm/tokens.ts`). */
  runId?: string;
  /** exec's `confirm` and `reason`: the agent's confirmation of a confirm-class command. */
  confirm?: { token: string; reason: string };
};

/**
 * One line, and the whole of it: the agent is told what it needs and what has
 * happened about it, and is given nothing to negotiate with.
 *
 * Two sentences because there are two truths (#753 E). When the Vault queued a
 * request, it is in the operator's notifications and on the Vault page, and the
 * decision resumes nothing: that is said, and what to do about it is the
 * agent's to judge, as with an item request (Frank, 2026-11-17). When no
 * request could be raised -- no agent to scope a grant to, a Vault that cannot
 * answer -- saying one was sent would be false, so the agent is told to ask for
 * the grant instead.
 */
export const PROCESS_INSPECTION_REFUSAL =
  "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; a request for it is waiting for the operator in Arc, and this chat is not resumed when they decide";

export const PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED =
  "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; no request for it could be raised, so ask the operator to grant this agent Process inspection in the Vault";

/**
 * Reading a sibling process on the gateway host is a Vault-granted capability
 * that nobody holds by default, Main included. A command that runs inside a
 * sandbox jail is never checked: the jail already denies it the node user's
 * processes, and asking the operator for a grant it could not use would be
 * noise.
 *
 * It sits beside `processGatewayAllowlist` rather than inside it because the
 * two answer different questions, and the 0.3.206 integration probe found the
 * state where that difference matters. A session whose sandbox host has no
 * runtime behind it keeps the nominal host `sandbox`, degrades to the gateway
 * host with a warning, and so never reaches the allowlist at all -- three
 * `/proc/1/...` reads ran unrefused on mai in exactly that state. The gate is
 * therefore decided by what the command actually gets, a jail or none, and the
 * caller in `bash-tools.exec.ts` owns that fact.
 */
export async function enforceProcessInspectionGrant(params: {
  command: string;
  workdir: string;
  agentId?: string;
  sessionKey?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
}): Promise<void> {
  const inspection = detectProcessInspection(params.command);
  const diagnostics = detectGatewayDiagnosticsAccess({
    command: params.command,
    workdir: params.workdir,
    env: params.env,
    homedir: params.homedir,
  });
  const reasons = [...inspection.reasons, ...diagnostics.reasons];
  if (reasons.length === 0) {
    return;
  }
  logInfo(`exec: process inspection detected (gateway): ${reasons.join(", ")}: ${params.command.slice(0, 200)}`);
  // A locked or unreachable Vault cannot answer, and the agent must still get
  // the one sentence rather than a second, differently worded error about a
  // subsystem it can do nothing about.
  let granted = false;
  let requested = false;
  if (params.agentId) {
    try {
      const check = await checkAgentExecProcessInspection({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        workspaceDir: params.workdir,
        reason: reasons.join("; "),
      });
      granted = check.granted;
      requested = check.requested;
    } catch (error) {
      logInfo(`exec: process inspection grant check failed (gateway): ${String(error)}`);
    }
  }
  if (!granted) {
    throw new PlatformRefusalError(requested ? PROCESS_INSPECTION_REFUSAL : PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
  }
}

export type ProcessGatewayAllowlistResult = {
  pendingResult?: AgentToolResult<ExecToolDetails>;
  /** The agent confirmed this command itself; the caller records it when it starts (`exec-confirm/record.ts`). */
  confirmedRun?: ConfirmedRun;
};

function isAnalyzablePlayerOneVaultReferenceCommand(
  params: ProcessGatewayAllowlistParams,
  segments: ReturnType<typeof analyzeShellCommand>["segments"],
): boolean {
  if (!params.vaultReferenceUse || segments.length === 0) {
    return false;
  }
  // A mediated command keeps the shape it always had: no command inside a
  // substitution, loop or conditional, and no file redirected.
  if (segments.some((segment) => segment.nested !== undefined || (segment.fileRedirects?.length ?? 0) > 0)) {
    return false;
  }
  const commandReferenceCount = findVaultReferenceOccurrences(params.command).length;
  if (commandReferenceCount === 0) {
    return false;
  }
  const mediatedReferenceCount = segments.reduce(
    (count, segment) =>
      isPlayerOneVaultExecutable(segment.argv[0]) ? count + findVaultReferenceOccurrences(segment.raw).length : count,
    0,
  );
  return mediatedReferenceCount === commandReferenceCount;
}

/**
 * Refusing a Vault-referencing command without saying how to fix it costs a
 * whole retry cycle. On 2026-09-07 one chat hit the same refusal nine times and
 * re-derived the same workaround eight of them (see `docs/technical/subsystems/vault.md`).
 *
 * The rule itself is right: a mediated command cannot take a detached approval,
 * so every reference has to sit inside a parsed `player-one-vault` segment. What was
 * missing is the split. The shell-shape analysis is already in hand at the
 * throw, so the refusal can name the construct that broke the parse and print
 * the two commands the agent should have run: the unmediated part as written,
 * then the `player-one-vault` segment on its own.
 */

/** The shell construct that stopped this command from being analysable. */
export type VaultShapeConstruct =
  | "heredoc"
  | "redirect"
  | "command-substitution"
  | "reference-outside-player-one-vault"
  | "parse-failure";

export type VaultShapeRefusal = {
  construct: VaultShapeConstruct;
  /** The refusal sentence: the construct named, then the split. */
  message: string;
  /** The part to run first, exactly as written. Absent when there is none. */
  unmediated?: string;
  /** The `player-one-vault` segment to run alone. Absent when no split exists. */
  mediated?: string;
};

/**
 * A blanked position, distinguishable from the source it replaced.
 *
 * Token boundaries are decided by "the source has whitespace here and the mask
 * kept it", so blanking with a space would turn quoted whitespace into a
 * boundary and split `sh -c 'git push origin main'` into four tokens.
 */
const BLANKED = "\u0000";

type ShellStructureScan = {
  /** The command with quoted text, substitutions and heredoc bodies blanked. */
  mask: string;
  /** The command with only the heredoc bodies blanked. */
  outsideHeredocs: string;
  hasHeredoc: boolean;
  hasCommandSubstitution: boolean;
  hasRedirect: boolean;
};

function readQuotedRegionEnd(command: string, start: number): number {
  const quote = command[start];
  let index = start + 1;
  while (index < command.length) {
    const ch = command[index];
    if (quote === '"' && ch === "\\" && index + 1 < command.length) {
      index += 2;
      continue;
    }
    if (ch === quote) {
      return index + 1;
    }
    index += 1;
  }
  return command.length;
}

function readSubstitutionRegionEnd(command: string, start: number): number {
  if (command[start] === "`") {
    let index = start + 1;
    while (index < command.length) {
      if (command[index] === "\\" && index + 1 < command.length) {
        index += 2;
        continue;
      }
      if (command[index] === "`") {
        return index + 1;
      }
      index += 1;
    }
    return command.length;
  }
  let depth = 0;
  let index = start + 1;
  while (index < command.length) {
    const ch = command[index];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
    index += 1;
  }
  return command.length;
}

type HeredocSpec = { delimiter: string; stripTabs: boolean };

function readHeredocSpec(command: string, start: number): { spec: HeredocSpec; end: number } | null {
  let index = start;
  let stripTabs = false;
  if (command[index] === "-") {
    stripTabs = true;
    index += 1;
  }
  while (command[index] === " " || command[index] === "\t") {
    index += 1;
  }
  const first = command[index];
  if (first === undefined) {
    return null;
  }
  if (first === "'" || first === '"') {
    const end = readQuotedRegionEnd(command, index);
    const delimiter = command.slice(index + 1, end - 1);
    return delimiter ? { spec: { delimiter, stripTabs }, end } : null;
  }
  let delimiter = "";
  while (index < command.length) {
    const ch = command[index];
    if (/[\s|&;<>]/u.test(ch)) {
      break;
    }
    delimiter += ch;
    index += 1;
  }
  return delimiter ? { spec: { delimiter, stripTabs }, end: index } : null;
}

/**
 * Walk the command once and record where its structure is and is not.
 *
 * `analyzeShellCommand` refuses the whole shape the moment it meets a redirect,
 * so at the throw its segments are empty and there is nothing to read a split
 * off. This scan answers the two questions the refusal needs -- which construct
 * is present, and which characters are real shell structure rather than quoted
 * text, substitution or heredoc body -- from the source text.
 */
function scanShellStructure(command: string): ShellStructureScan {
  // Code units, not code points: every index here has to address the same
  // character `command[index]` does, or the mask stops lining up with the source.
  const mask = command.split("");
  const outsideHeredocs = command.split("");
  let hasHeredoc = false;
  let hasCommandSubstitution = false;
  let hasRedirect = false;
  const blank = (target: string[], start: number, end: number) => {
    for (let index = Math.max(0, start); index < Math.min(end, target.length); index += 1) {
      target[index] = BLANKED;
    }
  };
  const pending: HeredocSpec[] = [];
  let index = 0;
  while (index < command.length) {
    const ch = command[index];
    if (ch === "\\" && index + 1 < command.length) {
      blank(mask, index, index + 2);
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = readQuotedRegionEnd(command, index);
      if (ch === '"' && /\$\(|`/u.test(command.slice(index, end))) {
        hasCommandSubstitution = true;
      }
      blank(mask, index, end);
      index = end;
      continue;
    }
    if (ch === "`" || (ch === "$" && command[index + 1] === "(")) {
      hasCommandSubstitution = true;
      const end = readSubstitutionRegionEnd(command, index);
      blank(mask, index, end);
      index = end;
      continue;
    }
    if (ch === "<" && command[index + 1] === "<" && command[index + 2] !== "<") {
      const opener = readHeredocSpec(command, index + 2);
      if (opener) {
        hasHeredoc = true;
        pending.push(opener.spec);
        index = opener.end;
        continue;
      }
    }
    if (ch === "<" || ch === ">") {
      hasRedirect = true;
      index += 1;
      continue;
    }
    if (ch === "\n" && pending.length > 0) {
      let cursor = index + 1;
      while (pending.length > 0) {
        const spec = pending.shift() as HeredocSpec;
        const bodyStart = cursor;
        let terminatorEnd = command.length;
        while (cursor <= command.length) {
          const newline = command.indexOf("\n", cursor);
          const lineEnd = newline === -1 ? command.length : newline;
          const line = command.slice(cursor, lineEnd).replace(/\r$/u, "");
          if ((spec.stripTabs ? line.replace(/^\t+/u, "") : line) === spec.delimiter) {
            terminatorEnd = lineEnd;
            cursor = lineEnd;
            break;
          }
          if (newline === -1) {
            terminatorEnd = command.length;
            cursor = command.length;
            break;
          }
          cursor = newline + 1;
        }
        blank(mask, bodyStart, terminatorEnd);
        blank(outsideHeredocs, bodyStart, terminatorEnd);
      }
      index = cursor;
      continue;
    }
    index += 1;
  }
  return {
    mask: mask.join(""),
    outsideHeredocs: outsideHeredocs.join(""),
    hasHeredoc,
    hasCommandSubstitution,
    hasRedirect,
  };
}

type CommandPart = { text: string; start: number };

/** The length of the separator starting here, or 0 when this is not one. */
function measureTopLevelSeparator(mask: string, index: number): number {
  const ch = mask[index];
  const next = mask[index + 1];
  if (ch === "\n" || ch === "\r" || ch === ";") {
    return 1;
  }
  if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
    return 2;
  }
  if (ch === "|") {
    return 1;
  }
  // `2>&1` and `>&2` name a descriptor; only a backgrounding `&` separates.
  if (ch === "&") {
    return next === undefined || /[\s;|]/u.test(next) ? 1 : 0;
  }
  return 0;
}

function splitTopLevelParts(command: string, mask: string): CommandPart[] {
  const parts: CommandPart[] = [];
  const pushPart = (from: number, to: number) => {
    const raw = command.slice(from, to);
    const text = raw.trim();
    if (text) {
      parts.push({ text, start: from + (raw.length - raw.trimStart().length) });
    }
  };
  let partStart = 0;
  let index = 0;
  while (index < command.length) {
    const separator = measureTopLevelSeparator(mask, index);
    if (separator > 0) {
      pushPart(partStart, index);
      index += separator;
      partStart = index;
      continue;
    }
    index += 1;
  }
  pushPart(partStart, command.length);
  return parts;
}

/** Split a part into tokens on the whitespace the mask kept as structure. */
function tokenizePart(text: string, mask: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (/\s/u.test(ch) && mask[index] !== BLANKED) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

const REDIRECTION_TOKEN = /^(?:\d+|&)?(?:>>|>|<<<|<)/u;

/**
 * Drop the redirections from the segment we are about to print.
 *
 * The parser refuses any `>` at all, so echoing the segment with its `2>&1`
 * still in place would hand the agent a command that is refused again.
 */
function stripRedirections(text: string, mask: string): string {
  const tokens = tokenizePart(text, mask);
  const kept: string[] = [];
  let skipTarget = false;
  for (const token of tokens) {
    if (skipTarget) {
      skipTarget = false;
      continue;
    }
    if (/^<<(?!<)/u.test(token)) {
      kept.push(token);
      continue;
    }
    const operator = REDIRECTION_TOKEN.exec(token);
    if (!operator) {
      kept.push(token);
      continue;
    }
    skipTarget = token.length === operator[0].length;
  }
  return kept.join(" ");
}

function unquoteExecutable(token: string | undefined): string | undefined {
  return token?.replace(/^['"]|['"]$/gu, "");
}

function trimTrailingSeparator(text: string): string {
  return text.replace(/(?:&&|\|\||[;|&\n\r])\s*$/u, "").trim();
}

function buildVaultShapeSplit(
  command: string,
  scan: ShellStructureScan,
): Pick<VaultShapeRefusal, "unmediated" | "mediated"> {
  const parts = splitTopLevelParts(command, scan.mask);
  const mediatedPart = parts.findLast((part) => {
    const partMask = scan.mask.slice(part.start, part.start + part.text.length);
    return (
      isPlayerOneVaultExecutable(unquoteExecutable(tokenizePart(part.text, partMask)[0])) &&
      findVaultReferenceOccurrences(part.text).length > 0
    );
  });
  if (!mediatedPart) {
    return {};
  }
  const partMask = scan.mask.slice(mediatedPart.start, mediatedPart.start + mediatedPart.text.length);
  const unmediated = trimTrailingSeparator(command.slice(0, mediatedPart.start));
  return {
    unmediated: unmediated || undefined,
    mediated: stripRedirections(mediatedPart.text, partMask),
  };
}

function describeParseFailure(reason: string | undefined): string {
  const readable = (reason ?? "unparseable shell shape").replace(/\n/gu, "\\n").replace(/\r/gu, "\\r");
  return `this command's shell shape could not be parsed (${readable})`;
}

/**
 * Build the refusal for a Vault reference the parser cannot mediate.
 *
 * Pure: it reads the command and the analysis already in hand, and returns the
 * construct, the split and the sentence. The caller throws `message`. Both
 * halves are rendered through `maskSecretShapes`, which keeps `vault:{id}`
 * references readable -- they are handles, not values -- and masks anything
 * else in the command that carries a secret shape.
 */
export function describeVaultShapeRefusal(input: {
  command: string;
  analysis: ExecCommandAnalysis | null;
  segments: readonly ExecCommandSegment[];
}): VaultShapeRefusal {
  const scan = scanShellStructure(input.command);
  const references = findVaultReferenceOccurrences(input.command).length;
  if (scan.hasHeredoc && references > 0 && findVaultReferenceOccurrences(scan.outsideHeredocs).length === 0) {
    return {
      construct: "heredoc",
      message:
        "exec denied: the Vault reference is inside a heredoc body, which is never an player-one-vault segment, so this command cannot be split. Write the file with workspace_edit_file, then run the command through player-one-vault.",
    };
  }
  const unmediatedSegment =
    input.analysis?.ok === true
      ? input.segments.find(
          (segment) =>
            !isPlayerOneVaultExecutable(segment.argv[0]) && findVaultReferenceOccurrences(segment.raw).length > 0,
        )
      : undefined;
  const { construct, cause } = scan.hasHeredoc
    ? ({ construct: "heredoc", cause: "the Vault reference shares this command with a heredoc" } as const)
    : scan.hasCommandSubstitution
      ? ({
          construct: "command-substitution",
          cause: "the Vault reference shares this command with a command substitution",
        } as const)
      : scan.hasRedirect
        ? ({ construct: "redirect", cause: "the Vault reference shares this command with a redirect" } as const)
        : unmediatedSegment
          ? ({
              construct: "reference-outside-player-one-vault",
              cause: `the Vault reference in \`${maskSecretShapes(unmediatedSegment.raw)}\` sits outside an player-one-vault segment`,
            } as const)
          : ({ construct: "parse-failure", cause: describeParseFailure(input.analysis?.reason) } as const);
  const split = buildVaultShapeSplit(input.command, scan);
  const label = construct === "heredoc" ? "the heredoc" : "the unmediated part";
  if (split.mediated && split.unmediated) {
    return {
      construct,
      ...split,
      message: `exec denied: ${cause}. Run ${label} first: \`${maskSecretShapes(split.unmediated)}\`, then run the player-one-vault segment on its own: \`${maskSecretShapes(split.mediated)}\`.`,
    };
  }
  if (split.mediated) {
    return {
      construct,
      ...split,
      message: `exec denied: ${cause}. Run the player-one-vault segment on its own: \`${maskSecretShapes(split.mediated)}\`.`,
    };
  }
  return {
    construct,
    message: `exec denied: ${cause}. Every Vault reference must sit inside its own player-one-vault command, and that command can carry no heredoc, redirect or $(...).`,
  };
}

/**
 * The programs a card asks about: each part of the line the allowlist did not
 * already let through, by name and once each. Empty when every part is allowed
 * and a gate asks instead (inline code under Conservative); the card then names
 * the first program.
 */
function programsAskedAbout(evaluation: {
  segments: ExecCommandSegment[];
  segmentSatisfiedBy: ReadonlyArray<string | null>;
}): string[] {
  const names: string[] = [];
  evaluation.segments.forEach((segment, index) => {
    // A builtin or an assignment (`export PATH=...`) may ask, but it is no program to name.
    if (evaluation.segmentSatisfiedBy[index] || judgeShellStateSegment(segment) !== null) {
      return;
    }
    const target = resolvePolicyTargetResolution(segment.resolution);
    const name = programNameOf(target?.executableName || segment.argv[0] || "");
    if (name && !names.includes(name)) {
      names.push(name);
    }
  });
  return names;
}

/**
 * A program the operator blocked on the agent's Permissions tab never runs, in
 * any mode (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md). Every part of
 * the line is checked, by program name, however it was invoked.
 */
function refuseBlockedPrograms(params: {
  command: string;
  allowlist: ExecAllowlistEntry[];
  cwd: string;
  env: Record<string, string>;
}): void {
  if (!params.allowlist.some((entry) => entry.blocked === true)) {
    return;
  }
  const analysis = analyzeShellCommand({ command: params.command, cwd: params.cwd, env: params.env });
  for (const segment of analysis.ok ? analysis.segments : []) {
    const blocked = matchBlockedProgram(params.allowlist, resolvePolicyTargetResolution(segment.resolution));
    if (blocked) {
      throw new PlatformRefusalError(
        `exec refused: ${describeProgram(blocked.pattern).name} is blocked for this agent. The operator can allow it again on the agent's Permissions tab.`,
      );
    }
  }
}

export async function processGatewayAllowlist(
  params: ProcessGatewayAllowlistParams,
): Promise<ProcessGatewayAllowlistResult> {
  const platform = params.platform ?? process.platform;
  const { approvals, hostSecurity, hostAsk, askFallback, permission } = resolveExecHostApprovalContext({
    agentId: params.agentId,
    security: params.security,
    ask: params.ask,
    host: "gateway",
  });
  // Under a permission mode (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md)
  // the strict gates -- inline code, heredocs, disguised commands -- ask under
  // Conservative alone. Without a stored mode they keep asking as before.
  const strictGates = permission ? permission.policy.strictGates : true;
  const everydayPrograms = permission?.policy.everydayPrograms === true;
  // A redirect that writes a file is one of the strict gates: it asks under
  // Conservative (and before modes), and is the program's own work elsewhere.
  const fileWrites = !strictGates;
  refuseBlockedPrograms({
    command: params.command,
    allowlist: approvals.allowlist,
    cwd: params.workdir,
    env: params.env,
  });
  const expandedReferenceRefusal = describeExpandedVaultReferenceRefusal({
    command: params.command,
    cwd: params.workdir,
    env: params.env,
  });
  if (expandedReferenceRefusal) {
    throw new PlatformRefusalError(expandedReferenceRefusal);
  }
  const allowlistEval = evaluateShellAllowlist({
    command: params.command,
    allowlist: approvals.allowlist,
    safeBins: params.safeBins,
    safeBinProfiles: params.safeBinProfiles,
    cwd: params.workdir,
    env: params.env,
    platform,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
    everydayPrograms,
    fileWrites,
  });
  const allowlistMatches = allowlistEval.allowlistMatches;
  const analysisOk = allowlistEval.analysisOk;
  const allowlistSatisfied = hostSecurity === "allowlist" && analysisOk ? allowlistEval.allowlistSatisfied : false;
  // Linux allowlist evaluation can stop after the first unsatisfied chain part,
  // so its returned segments are only a prefix. Reference ownership needs a
  // complete, independent shell-shape parse. The same parse remains the fallback
  // when allowlist analysis rejects a quoted line continuation.
  const shellShapeAnalysis =
    params.vaultReferenceUse === true || !analysisOk
      ? analyzeShellCommand({
          command: params.command,
          cwd: params.workdir,
          env: params.env,
          // player-one-vault is a Linux/POSIX runtime boundary even when this source is
          // exercised by the Windows development test runner.
          platform: params.vaultReferenceUse === true ? "linux" : platform,
        })
      : null;
  const securitySegments =
    params.vaultReferenceUse === true
      ? shellShapeAnalysis?.ok
        ? shellShapeAnalysis.segments
        : []
      : analysisOk
        ? allowlistEval.segments
        : shellShapeAnalysis?.ok
          ? shellShapeAnalysis.segments
          : [];
  const vaultReferenceCommand = isAnalyzablePlayerOneVaultReferenceCommand(params, securitySegments);
  if (params.vaultReferenceUse === true && !vaultReferenceCommand) {
    throw new PlatformRefusalError(
      describeVaultShapeRefusal({
        command: params.command,
        analysis: shellShapeAnalysis,
        segments: securitySegments,
      }).message,
    );
  }
  // All mediated forms fail closed before process spawn. Immutable refs and
  // connected-tool refs are checked by the trusted bridge, while structured
  // bindings are opened and registered with the destination-scoped broker.
  // Their Vault access replaces generic command approval, but the explicit
  // heredoc, inline-eval and obfuscation guards below still apply.
  const vaultMediatedCommand =
    vaultReferenceCommand || params.vaultBindingUse === true || params.vaultConnectionUse === true;
  const strictInlineEval = permission ? permission.policy.strictGates : params.strictInlineEval === true;
  const inlineEvalHit = strictInlineEval
    ? (securitySegments
        .map((segment) => detectInterpreterInlineEvalArgv(segment.resolution?.effectiveArgv ?? segment.argv))
        .find((entry) => entry !== null) ?? null)
    : null;
  if (inlineEvalHit) {
    params.warnings.push(
      `Warning: strict inline-eval mode requires explicit approval for ${describeInterpreterInlineEval(
        inlineEvalHit,
      )}.`,
    );
  }
  // What runs is the command exactly as the agent wrote it. The parse above
  // decides whether it may run (its programs, the list, Always); it is never
  // rendered back into the line that runs. A line rebuilt from parsed words
  // lost every heredoc body, quoted globs and variables into literals, and
  // dropped what followed a heredoc's terminator (mai, 2026-09-28).
  const detectedObfuscation = detectCommandObfuscation(params.command);
  if (detectedObfuscation.detected) {
    logInfo(`exec: obfuscation detected (gateway): ${detectedObfuscation.reasons.join(", ")}`);
  }
  // A disguised command asks only where the strict gates do; elsewhere it is
  // logged and runs, like any other command the mode allows.
  const obfuscation = { ...detectedObfuscation, detected: detectedObfuscation.detected && strictGates };
  if (obfuscation.detected) {
    params.warnings.push(`⚠️ Obfuscated command detected: ${obfuscation.reasons.join("; ")}`);
  }
  // The complete parse, which the agent-confirm gate reads below.
  const completeSegments = analyzeCompleteShellCommand({
    command: params.command,
    cwd: params.workdir,
    env: params.env,
    platform,
  });
  // The process-inspection gate is NOT here: `enforceProcessInspectionGrant`
  // above runs at the exec tool's own host branch, which is the only place that
  // knows whether the command gets a jail. This function is reached for
  // `host: "gateway"` alone, and the state the 0.3.206 probe found never is.
  const recordMatchedAllowlistUse = (resolvedPath?: string) => {
    if (allowlistMatches.length === 0) {
      return;
    }
    const seen = new Set<string>();
    for (const match of allowlistMatches) {
      if (seen.has(match.pattern)) {
        continue;
      }
      seen.add(match.pattern);
      recordAllowlistUse(approvals.file, params.agentId, match, resolvedPath);
    }
  };
  const hasHeredocSegment = securitySegments.some((segment) => segment.heredoc === true);
  // Named for a run with nobody to ask; the allowlist verdict already asks.
  const fileWriteAsks =
    !fileWrites && hostSecurity === "allowlist" && securitySegments.some((segment) => writesFileByRedirect(segment));
  const requiresHeredocApproval =
    strictGates &&
    hostSecurity === "allowlist" &&
    hasHeredocSegment &&
    (vaultMediatedCommand || (analysisOk && allowlistSatisfied));
  const requiresInlineEvalApproval = inlineEvalHit !== null;
  const requiresAsk =
    (!vaultMediatedCommand &&
      requiresExecApproval({
        ask: hostAsk,
        security: hostSecurity,
        analysisOk,
        allowlistSatisfied,
      })) ||
    requiresHeredocApproval ||
    requiresInlineEvalApproval ||
    obfuscation.detected;
  if (requiresHeredocApproval) {
    params.warnings.push("Warning: heredoc execution requires explicit approval in allowlist mode.");
  }

  const vaultProtectedCommandRequested =
    params.vaultReferenceUse === true || params.vaultBindingUse === true || params.vaultConnectionUse === true;
  if (requiresAsk && params.waitForApproval && vaultProtectedCommandRequested) {
    throw new PlatformRefusalError(
      "exec denied: this Vault-backed command shape needs a separate command approval that is not available in this execution path. Avoid heredocs, strict inline evaluation and obfuscation; keep each Vault reference inside an player-one-vault command.",
    );
  }

  // The agent-confirm gate (operator ruling 2026-10-20), in every permission
  // mode and before any card: a command of a confirm class (a recursive forced
  // delete) runs only once the agent has seen its targets and confirmed it with
  // a one-time token, and never against a hard stop. It asks no operator: once
  // confirmed, the command meets the gates above exactly as any other command.
  const confirmGate =
    permission === null
      ? ({ kind: "pass" } as const)
      : await runExecConfirmGate({
          line: { command: params.command, segments: completeSegments },
          context: { cwd: params.workdir, env: params.env, platform },
          workspaceRoots: params.workspaceRoots ?? [],
          sessionKey: params.sessionKey ?? "",
          runId: params.runId ?? "",
          ...(params.confirm ? { presented: params.confirm } : {}),
        });
  if (confirmGate.kind === "refused") {
    logInfo(`exec: agent-confirm hard stop (gateway): class=${confirmGate.classId}`);
    throw new PlatformRefusalError(confirmGate.message);
  }

  // Nobody to ask in this run. A teammate the operator's own chat started asks
  // there: the card is raised in that chat, and this run waits on it as a chat
  // turn's would. Anything else gets no card: the run is told which gate
  // stopped it and what makes the command runnable, in the tool result it can
  // act on. A confirm-class command that would still ask the operator after
  // the agent's own confirmation is refused before that confirmation, naming
  // both steps, since this run can take only the first.
  const leadChat = requiresAsk && params.attended !== true ? params.askLeadChat?.() : undefined;
  if (requiresAsk && params.attended !== true && !leadChat) {
    throw new PlatformRefusalError(
      buildUnattendedApprovalRefusal({
        host: "gateway",
        gates: describeAskGates({
          ask: hostAsk,
          security: hostSecurity,
          analysisOk,
          allowlistSatisfied,
          heredoc: requiresHeredocApproval,
          fileWrite: fileWriteAsks,
          inlineEval: requiresInlineEvalApproval,
          obfuscated: obfuscation.detected,
        }),
        ...(confirmGate.kind === "pass"
          ? {}
          : {
              confirmClass:
                confirmGate.kind === "required" ? confirmGate.payload.classLabel : confirmGate.run.classLabel,
            }),
      }),
    );
  }
  if (confirmGate.kind === "required") {
    logInfo(
      `exec: agent-confirm required (gateway): class=${confirmGate.payload.class} targets=${confirmGate.payload.targets.length} unresolved=${confirmGate.payload.unresolved.length}`,
    );
    return { pendingResult: buildConfirmRequiredResult(confirmGate.payload) };
  }
  const confirmedRun = confirmGate.kind === "confirmed" ? confirmGate.run : undefined;
  // The card for a confirmed delete still asks it as a delete ("Can Nova
  // delete build/?"), with Always like any other command (2026-10-20).
  const recursiveForceDelete = confirmedRun?.classId === "recursive-force-delete";

  if (requiresAsk) {
    // Worked out once, when the card is raised (#792): whether the card offers
    // Always allow, what the answer writes, and what the agent is told it got
    // all read this, so the button can no longer promise a standing answer the
    // write then declines to keep.
    // The whole line, judged part by part without stopping at the first miss.
    const complete = evaluateCompleteShellAllowlist({
      command: params.command,
      allowlist: approvals.allowlist,
      safeBins: params.safeBins,
      safeBinProfiles: params.safeBinProfiles,
      cwd: params.workdir,
      env: params.env,
      platform,
      trustedSafeBinDirs: params.trustedSafeBinDirs,
      everydayPrograms,
      fileWrites,
    });
    // Where the strict gates stand, a heredoc or a redirect that writes a file
    // asks however the list is set, so Always could not stop this card coming
    // back, even while a program in the line is what asks today.
    const lineSegments = complete?.segments ?? securitySegments;
    const heredocAlwaysAsks =
      strictGates && hostSecurity === "allowlist" && lineSegments.some((segment) => segment.heredoc === true);
    const fileWriteAlwaysAsks =
      !fileWrites && hostSecurity === "allowlist" && lineSegments.some((segment) => writesFileByRedirect(segment));
    const allowAlwaysPlan = planAllowAlways({
      command: params.command,
      security: hostSecurity,
      ask: hostAsk,
      gate: requiresInlineEvalApproval
        ? "inline-eval"
        : requiresHeredocApproval || heredocAlwaysAsks
          ? "heredoc"
          : fileWriteAlwaysAsks
            ? "file-redirect"
            : obfuscation.detected
              ? "obfuscation"
              : undefined,
      // Under a mode Always saves the program for good, interpreters included,
      // stored by name when PATH finds it (the operator's rulings, 2026-09-24).
      interpretersAllowed: permission !== null,
      storeProgramNames: permission !== null,
      everydayPrograms,
      fileWrites,
      allowlist: approvals.allowlist,
      safeBins: params.safeBins,
      safeBinProfiles: params.safeBinProfiles,
      cwd: params.workdir,
      env: params.env,
      platform,
      trustedSafeBinDirs: params.trustedSafeBinDirs,
    });
    // Every program the line runs that nothing lets through yet, not only the
    // first part's: `cd dir && weasyprint ...` asks about weasyprint, not `cd`.
    const programs = programsAskedAbout(complete ?? allowlistEval);
    // A card raised in the operator's chat for a teammate is that chat's card:
    // the teammate's own turn source is not where the question is, so it
    // neither decides the surface nor routes the card to a channel.
    const turnSource: Pick<
      ProcessGatewayAllowlistParams,
      "turnSourceChannel" | "turnSourceTo" | "turnSourceAccountId" | "turnSourceThreadId" | "turnSourceOwner"
    > = leadChat ? {} : params;
    const requestArgs = buildDefaultExecApprovalRequestArgs({
      warnings: params.warnings,
      approvalRunningNoticeMs: params.approvalRunningNoticeMs,
      createApprovalSlug,
      turnSourceChannel: turnSource.turnSourceChannel,
      turnSourceAccountId: turnSource.turnSourceAccountId,
      turnSourceOwner: turnSource.turnSourceOwner,
    });
    const registerGatewayApproval = async (approvalId: string) =>
      await registerExecApprovalRequestForHostOrThrow({
        approvalId,
        command: params.command,
        env: params.requestedEnv,
        workdir: params.workdir,
        host: "gateway",
        security: hostSecurity,
        ask: hostAsk,
        ...buildExecApprovalRequesterContext({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
        }),
        resolvedPath: resolveApprovalAuditCandidatePath(allowlistEval.segments[0]?.resolution ?? null, params.workdir),
        alwaysAllowPersists: allowAlwaysPlan.shortfall === undefined,
        ...buildExecApprovalTurnSourceContext(turnSource),
        ...(leadChat ? { askSessionKey: leadChat } : {}),
        // What the card asks ("Can Nova use Python and rsync?"), and under a
        // mode the 30-minute window (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md).
        programs,
        ...(recursiveForceDelete ? { recursiveForceDelete: true } : {}),
        ...(permission ? { permissionMode: permission.mode, timeoutMs: PERMISSION_APPROVAL_WINDOW_MS } : {}),
      });
    const {
      approvalId,
      approvalSlug,
      warningText,
      expiresAtMs,
      preResolvedDecision,
      initiatingSurface,
      sentApproverDms,
      unavailableReason,
    } = await createAndRegisterDefaultExecApprovalRequest({
      ...requestArgs,
      register: registerGatewayApproval,
    });
    const resolvedPath = resolveApprovalAuditCandidatePath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    );
    const effectiveTimeout = typeof params.timeoutSec === "number" ? params.timeoutSec : params.defaultTimeoutSec;
    // Asked first, so the target knows whether the Vault has answered, also for the first command after a restart.
    await maskableSecrets();
    const followupTarget = buildExecApprovalFollowupTarget({
      approvalId,
      command: params.command,
      host: "gateway",
      origin: params.origin,
      sessionKey: params.notifySessionKey,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceTo: params.turnSourceTo,
      turnSourceAccountId: params.turnSourceAccountId,
      turnSourceThreadId: params.turnSourceThreadId,
      quiet: permission !== null,
    });

    const resolveApprovalOutcome = async (onFailure: () => void) => {
      const decision = await resolveApprovalDecisionOrUndefined({
        approvalId,
        preResolvedDecision,
        expiresAtMs,
        onFailure,
      });
      if (decision === undefined) {
        return { status: "failed" } as const;
      }

      const {
        baseDecision,
        approvedByAsk: initialApprovedByAsk,
        deniedReason: initialDeniedReason,
      } = createExecApprovalDecisionState({
        decision,
        askFallback,
        obfuscationDetected: obfuscation.detected,
      });
      let approvedByAsk = initialApprovedByAsk;
      let deniedReason = initialDeniedReason;

      if (baseDecision.timedOut && askFallback === "allowlist") {
        if (!analysisOk || !allowlistSatisfied) {
          deniedReason = "approval-timeout (allowlist-miss)";
        } else {
          approvedByAsk = true;
        }
      } else if (decision === "allow-once") {
        approvedByAsk = true;
      } else if (decision === "allow-always") {
        approvedByAsk = true;
        // Every part of the command, from the complete parse: the verdict's
        // segments stop at the first unsatisfied part of a chain (#792).
        for (const pattern of allowAlwaysPlan.keep) {
          addAllowlistEntry(approvals.file, params.agentId, pattern);
        }
        if (allowAlwaysPlan.interpreters.length > 0) {
          const interpreters = allowAlwaysPlan.interpreters.join(", ");
          logInfo(`exec: allow-always ran once, no standing entry for ${interpreters} (gateway)`);
          params.warnings.push(
            `${interpreters} runs whatever code it is given, so this approval covers this run alone.`,
          );
        }
        if (allowAlwaysPlan.shortfall) {
          logInfo(
            `exec: allow-always kept no standing answer for this command (${allowAlwaysPlan.shortfall}, gateway)`,
          );
        }
      }

      if (hostSecurity === "allowlist" && (!analysisOk || !allowlistSatisfied) && !approvedByAsk) {
        deniedReason = deniedReason ?? "allowlist-miss";
      }

      if (deniedReason) {
        return { status: "denied", reason: deniedReason, timedOut: baseDecision.timedOut } as const;
      }
      // What the operator's answer covers, for the follow-up to say (#793). A
      // run the fallback policy let through had no answer to describe.
      const grant: ExecApprovalGrant | undefined =
        decision === "allow-once"
          ? { decision }
          : decision === "allow-always"
            ? { decision, allowAlways: { keep: allowAlwaysPlan.keep, shortfall: allowAlwaysPlan.shortfall } }
            : undefined;
      return { status: "approved", grant } as const;
    };

    if (params.waitForApproval) {
      const outcome = await resolveApprovalOutcome(() => {});
      if (outcome.status === "failed") {
        throw new Error("Exec approval request failed.");
      }
      if (outcome.status === "denied") {
        throw new PlatformRefusalError(`exec denied: ${outcome.reason}`);
      }
      if (confirmedRun && !(await confirmedRun.stillAsConfirmed().catch(() => false))) {
        throw new PlatformRefusalError(
          "exec denied: the targets changed while the approval waited, so nothing ran. Run the command again to see them and confirm afresh.",
        );
      }
      recordMatchedAllowlistUse(resolvedPath ?? undefined);
      return confirmedRun ? { confirmedRun } : {};
    }

    // The run is reported by a follow-up turn, so a Once or Always pressed in
    // the chat shows typing until that turn is done.
    expectExecApprovalFollowupTurn({ approvalId, sessionKey: params.notifySessionKey, expiresAtMs });
    void (async () => {
      const outcome = await resolveApprovalOutcome(
        () =>
          void sendExecApprovalFollowupResult(followupTarget, {
            status: "failed",
            reason: "approval-request-failed",
          }),
      );
      if (outcome.status === "failed") {
        return;
      }
      if (outcome.status === "denied") {
        // A timeout is its own event. It reads as "expired at HH:MM" on the
        // card and keeps its buttons, disabled; only a decision the operator
        // actually took reads as a deny.
        await sendExecApprovalFollowupResult(
          followupTarget,
          outcome.timedOut
            ? { status: "expired", reason: outcome.reason, expiredAtMs: expiresAtMs }
            : { status: "denied", reason: outcome.reason },
        );
        return;
      }

      recordMatchedAllowlistUse(resolvedPath ?? undefined);
      const { grant } = outcome;
      // The agent confirmed the targets before the card; a person has answered
      // since, so the targets are checked again before anything is removed.
      if (confirmedRun && !(await confirmedRun.stillAsConfirmed().catch(() => false))) {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "confirmed-targets-changed",
          grant,
        });
        return;
      }

      let run: Awaited<ReturnType<typeof runExecProcess>> | null = null;
      let prepared: { execCommand: string; env: Record<string, string> } | undefined;
      try {
        prepared = params.prepareApprovedExecution ? await params.prepareApprovedExecution() : undefined;
      } catch {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "secure-preparation-failed",
          grant,
        });
        return;
      }
      try {
        run = await runExecProcess({
          command: params.command,
          execCommand: prepared?.execCommand,
          workdir: params.workdir,
          env: prepared?.env ?? params.env,
          sandbox: undefined,
          containerWorkdir: null,
          usePty: params.pty,
          warnings: params.warnings,
          maxOutput: params.maxOutput,
          pendingMaxOutput: params.pendingMaxOutput,
          ...(params.outputFile ? { outputFile: params.outputFile } : {}),
          // Deliberate, not an oversight: this run already wakes the chat
          // through its own `exec-approval-followup` delivery below, which is
          // the only exec-approval entry that starts a turn. A completion
          // callback here would wake it a second time for one command.
          notifyOnExit: false,
          notifyOnExitEmptySuccess: false,
          scopeKey: params.scopeKey,
          sessionKey: params.notifySessionKey,
          origin: params.origin,
          timeoutSec: effectiveTimeout,
        });
        if (confirmedRun) {
          void recordConfirmedRun(confirmedRun);
        }
      } catch {
        await sendExecApprovalFollowupResult(followupTarget, {
          status: "failed",
          reason: "spawn-failed",
          grant,
        });
        return;
      }

      markBackgrounded(run.session);

      const processOutcome = await run.promise;
      // A halt ended it (bash-process-halt.ts): the follow-up would start a
      // turn in the halted session and report the killed command as finished
      // (review of the background-command halt, finding 3). The halt's notice
      // tells the session; the registry records that the halt ended it.
      if (run.session.endedByHalt) {
        stopExecApprovalChatTyping(approvalId);
        return;
      }
      // From the session, not the outcome: the outcome's copy is trimmed, and
      // the line offset in the marker has to land in the text `process log`
      // pages, which is this one.
      const output = run.session.aggregated;
      const shorten = (text: string) =>
        renderApprovedRunOutput({
          text,
          page: { sessionId: run.session.id, retainMs: resolveSessionRetainMs(run.session) },
          startDropped: run.session.truncated,
        });
      const exitCode = processOutcome.exitCode ?? undefined;
      // A run exec classed as failed is reported failed, whatever its code: a
      // killed run has none, and reading that as 0 told the chat it succeeded.
      await sendExecApprovalFollowupResult(
        followupTarget,
        processOutcome.status === "failed" || processOutcome.timedOut || (exitCode !== undefined && exitCode !== 0)
          ? {
              status: "failed",
              reason: processOutcome.timedOut
                ? "timeout"
                : exitCode !== undefined && exitCode !== 0
                  ? "non-zero-exit"
                  : processOutcome.status === "failed"
                    ? processOutcome.failureKind
                    : "non-zero-exit",
              output: output || undefined,
              exitCode,
              timedOut: processOutcome.timedOut,
              grant,
            }
          : {
              status: "completed",
              output: output || undefined,
              exitCode,
              grant,
            },
        shorten,
      );
    })();

    return {
      pendingResult: buildExecApprovalPendingToolResult({
        host: "gateway",
        command: params.command,
        cwd: params.workdir,
        warningText,
        alwaysAllowText: describeAllowAlwaysOffer(allowAlwaysPlan),
        quiet: permission !== null,
        facts: {
          ...(params.agentId ? { agentId: params.agentId } : {}),
          programs,
          ...(recursiveForceDelete
            ? {
                recursiveForceDelete: true,
                deleteTargets: execApprovalDeleteTargets(renderExecApprovalCommandText(params.command)),
              }
            : {}),
          alwaysAllowPersists: allowAlwaysPlan.shortfall === undefined,
          security: hostSecurity,
        },
        approvalId,
        approvalSlug,
        expiresAtMs,
        initiatingSurface,
        sentApproverDms,
        unavailableReason,
      }),
    };
  }

  if (!vaultMediatedCommand && hostSecurity === "allowlist" && (!analysisOk || !allowlistSatisfied)) {
    throw new PlatformRefusalError("exec denied: allowlist miss");
  }

  recordMatchedAllowlistUse(
    resolveApprovalAuditCandidatePath(allowlistEval.segments[0]?.resolution ?? null, params.workdir) ?? undefined,
  );

  return confirmedRun ? { confirmedRun } : {};
}
