import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { RUN_LEFT_CODE } from "../gateway/node-invoke-resume.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.js";
import { NODE_SHELL_CLOSE_COMMAND, NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import { registerNodeShellRun, type NodeShellRunListener } from "../infra/node-shell-runs.js";
import { recordNodeUse } from "../infra/node-usage.js";
import {
  readSidekickModeFromCaps,
  sidekickCapsAdmitShell,
  sidekickModeRefusalMessage,
} from "../infra/sidekick-mode.js";
import { logInfo, logWarn } from "../logger.js";
import { prepareNodeShellRunNoticeSecrets, type NodeShellRunNoticeSecrets } from "../run-notice/exec-ref.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { createStreamScrubber, scrubExactValues } from "../vault/exact-scrub.js";
import {
  addSession,
  createSessionSlug,
  appendOutput,
  capTextHead,
  deleteSession,
  getSession,
  markExited,
  type ProcessSession,
} from "./bash-process-registry.js";
import {
  type NodeOutputConfig,
  type NodeOutputLimits,
  resolveNodeOutputLimits,
  resolveNodeWireClampBytes,
  splitShownBudget,
} from "./bash-tools.exec-node-output.js";
import {
  claimNodeShell,
  lastSeenNodeShell,
  NODE_SHELL_BUSY_CODE,
  nodeShellRunInFlight,
  oneOffShellKeyFor,
  rememberNodeShell,
  type NodeShellRunInFlight,
} from "./bash-tools.exec-node-shell-busy.js";
import {
  NODE_SHELL_MISMATCH_CODE,
  NODE_SHELL_MODE_REFUSED_CODE,
  nodeShellRefusal,
  normalizeNodeShellName,
  parseNodeShellRunResult,
  parseNodeShellStartAck,
  type NodeShellError,
  type NodeShellName,
  type NodeShellRunParams,
  type NodeShellRunResult,
  type NodeShellStartAck,
} from "./bash-tools.exec-node-shell-contract.js";
import { buildNodeShellResultText, buildNodeShellStartedText } from "./bash-tools.exec-node-shell-result.js";
import { endStoppedRun, untilStopped } from "./bash-tools.exec-node-shell-stop.js";
import { prepareNodeShellSecrets, type NodeShellSecrets } from "./bash-tools.exec-node-shell-vault.js";
import { registerExecCompletionCallback, type ExecProcessOutcome } from "./bash-tools.exec-runtime.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import { isExecWakeIdTaken } from "./bash-tools.exec-wake.js";
import { keepsOutputAsWritten } from "./tool-result-mask/as-written.js";
import { callGatewayTool } from "./tools/gateway.js";

/**
 * `exec host=node` against a Sidekick computer.
 *
 * The headless node host next door (`bash-tools.exec-host-node.ts`) prepares an
 * argv through `system.run.prepare` and runs one detached process. This path is
 * a different shape end to end: the command is text, it runs in a shell that
 * lives across calls, the gateway resolves Vault references into values that
 * travel with it, and the result is a full contract rather than one stream.
 * Sharing code between the two would mean a branch in every step, so they are
 * separate files that share only the node list and the process registry.
 */

export type ExecuteNodeShellCommandParams = {
  node: NodeListNode;
  command: string;
  /** The workdir the model asked for, if any. The gateway's own default is not sent. */
  requestedWorkdir?: string;
  /** The gateway-side workspace the Vault grant check is scoped to. */
  vaultWorkspaceRoot: string;
  env?: Record<string, string>;
  requestedShell?: string;
  /** True when the exec call asked to background or yield. */
  startRequested: boolean;
  /**
   * How long a `yieldMs` call waits for the run before it backgrounds, already
   * clamped by the exec tool -- the same window the gateway host waits. Zero or
   * absent is `background: true`, which backgrounds the moment the computer
   * says the command started.
   */
  yieldWindowMs?: number | null;
  timeoutSec?: number;
  defaultTimeoutSec: number;
  /** The `maxOutput` the model asked for, if it asked at all. */
  requestedOutputChars?: number;
  /** `tools.exec.nodeOutput`; the defaults apply when it is absent. */
  nodeOutput?: NodeOutputConfig;
  sessionKey?: string;
  scopeKey?: string;
  agentId?: string;
  notifyOnExit: boolean;
  /** Stored values to hold whole in the output of a started command (`bash-process-registry.ts`). */
  storedValues?: readonly string[];
  origin?: MessageOrigin;
  warnings: string[];
  /** The tool call's own signal: a Stop ends the wait and the command (`bash-tools.exec-node-shell-stop.ts`). */
  signal?: AbortSignal;
};

const MIN_INVOKE_TIMEOUT_MS = 10_000;
const INVOKE_TIMEOUT_MARGIN_MS = 5_000;
// How long a command's start is waited for: the caller's own `yieldMs` window, within these bounds. A busy computer
// took longer than the 10s a close gets (a one-off shell, a stop), and the default `yieldMs` is 10s itself.
const START_WAIT_MIN_MS = 20_000;
const START_WAIT_MAX_MS = 30_000;

export function shellSessionKeyFor(params: Pick<ExecuteNodeShellCommandParams, "sessionKey" | "agentId">): string {
  return params.sessionKey?.trim() || (params.agentId ? `agent:${params.agentId}` : "exec");
}

async function invokeShell(params: {
  nodeId: string;
  command: string;
  invokeParams: Record<string, unknown>;
  timeoutMs: number;
}): Promise<unknown> {
  const raw = await callGatewayTool<{ payload?: unknown }>(
    "node.invoke",
    { timeoutMs: params.timeoutMs },
    {
      nodeId: params.nodeId,
      command: params.command,
      // The node registry's own default is 30s, which is shorter than most
      // commands worth running; it has to be told the same ceiling the socket
      // call is using or a long command dies as a TIMEOUT with no output.
      timeoutMs: params.timeoutMs,
      params: params.invokeParams,
      idempotencyKey: crypto.randomUUID(),
    },
  );
  return raw?.payload;
}

type HeldNodeShellRun = {
  /** Stop holding the id; an exit for it is dropped again, as it was before. */
  release: () => void;
  /** Hand the run to the session's listener, replaying what arrived first. */
  attach: (listener: NodeShellRunListener) => void;
};

/**
 * Hold the run id BEFORE the invoke, because the exit can beat the answer.
 *
 * The computer streams from a task it spawns and orders nothing between that
 * task and the acknowledgement it answers the invoke with (the Sidekick core
 * emits `shell.exit` from the spawned run), while the gateway drops a
 * `shell.exit` for a run nobody holds, silently and by design
 * (`gateway/server-node-events.ts`). Registering after the acknowledgement
 * therefore loses the whole run whenever a command finishes inside the round
 * trip: the session never exits, and a finished command reads as running.
 *
 * The run id is made here before the invoke, so there is nothing to wait for.
 * What arrives before there is a session to append to is buffered and replayed
 * in order, which keeps the registry the routing seam it says it is rather than
 * giving it a queue.
 */
function holdNodeShellRun(runId: string): HeldNodeShellRun {
  const buffered: Array<(listener: NodeShellRunListener) => void> = [];
  let live: NodeShellRunListener | null = null;
  const release = registerNodeShellRun(runId, {
    onOutput: (stream, chunk) => {
      if (live) {
        live.onOutput(stream, chunk);
        return;
      }
      buffered.push((listener) => listener.onOutput(stream, chunk));
    },
    onExit: (payload) => {
      if (live) {
        live.onExit(payload);
        return;
      }
      buffered.push((listener) => listener.onExit(payload));
    },
  });
  return {
    release,
    attach: (listener) => {
      live = listener;
      for (const replay of buffered.splice(0)) {
        replay(listener);
      }
    },
  };
}

/**
 * The value if it lands inside `ms`, null if the window closes on it first.
 *
 * The timer is unrefed: a yield window is a courtesy to the model, and a
 * runtime that is shutting down must not be held up waiting one out.
 */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref();
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function createNodeShellSession(params: {
  runId: string;
  command: string;
  cwd?: string;
  maxOutputChars: number;
  retainMs: number;
  sessionKey?: string;
  scopeKey?: string;
  notifyOnExit: boolean;
  origin?: MessageOrigin;
  remoteKill?: ProcessSession["remoteKill"];
  storedValues?: readonly string[];
}): ProcessSession {
  const session: ProcessSession = {
    id: params.runId,
    command: params.command,
    scopeKey: params.scopeKey,
    sessionKey: params.sessionKey,
    ...(params.origin ? { origin: params.origin } : {}),
    notifyOnExit: params.notifyOnExit,
    ...(params.storedValues
      ? { storedValues: params.storedValues, asWritten: keepsOutputAsWritten(params.sessionKey, params.origin) }
      : {}),
    startedAt: Date.now(),
    cwd: params.cwd,
    maxOutputChars: params.maxOutputChars,
    totalOutputChars: 0,
    pendingStdout: [],
    pendingStderr: [],
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    aggregated: "",
    tail: "",
    exited: false,
    truncated: false,
    // The process tool treats "backgrounded" as "the agent may still ask about
    // it". A node run has no local child either way, and a run whose id the
    // result just printed has to answer `process log`, so both modes are.
    backgrounded: true,
    // The result showed the model the head of the output, so paging continues
    // from there; keeping the tail instead would page a different output than
    // the one the result described.
    retainHead: true,
    retainMs: params.retainMs,
    remoteKill: params.remoteKill,
  };
  addSession(session);
  return session;
}

type NodeShellCombinedSecrets = NodeShellSecrets & {
  noticeIds: string[];
};

function mergeNodeShellSecrets(
  vault: NodeShellSecrets | null,
  runNotice: NodeShellRunNoticeSecrets | null,
): NodeShellCombinedSecrets | null {
  if (!vault && !runNotice) {
    return null;
  }
  const substitutions: Record<string, string> = {
    ...vault?.substitutions,
    ...runNotice?.substitutions,
  };
  const values = [...new Set([...(vault?.values ?? []), ...(runNotice?.values ?? [])])];
  return {
    itemIds: vault?.itemIds ?? [],
    noticeIds: runNotice?.noticeIds ?? [],
    substitutions,
    values,
    forget: () => {
      for (const key of Object.keys(substitutions)) {
        delete substitutions[key];
      }
      vault?.forget();
      runNotice?.forget();
    },
    release: async () => {
      await vault?.release();
    },
  };
}

function scrubResultStreams(result: NodeShellRunResult, secrets: NodeShellCombinedSecrets | null): number {
  if (!secrets || secrets.values.length === 0) {
    return 0;
  }
  const stdout = scrubExactValues(result.stdout, secrets.values);
  const stderr = scrubExactValues(result.stderr, secrets.values);
  result.stdout = stdout.text;
  result.stderr = stderr.text;
  const error = result.error?.message ? scrubExactValues(result.error.message, secrets.values) : undefined;
  if (error && result.error) {
    result.error.message = error.text;
  }
  return stdout.matches + stderr.matches + (error?.matches ?? 0);
}

function isNodeShellFailure(result: NodeShellRunResult | null): boolean {
  return !result || result.timedOut || result.ok === false || result.exitCode !== 0;
}

function nodeShellExitFailure(
  result: NodeShellRunResult | null,
): { kind: "overall-timeout" | "runtime-error"; reason: string } | undefined {
  if (!result) {
    return { kind: "runtime-error", reason: "the computer ended the run without a readable result" };
  }
  if (result.timedOut) {
    return {
      kind: "overall-timeout",
      reason: result.error?.message ?? "the command timed out on the computer",
    };
  }
  if (result.error?.message) {
    return { kind: "runtime-error", reason: result.error.message };
  }
  if (result.ok === false || result.exitCode === null) {
    return { kind: "runtime-error", reason: "the command ended without an exit code" };
  }
  return undefined;
}

function detailsFor(params: {
  result: NodeShellRunResult;
  sessionId: string;
  startedAt: number;
  shownChars: number;
  storedValues?: readonly string[];
  cwd?: string;
}): ExecToolDetails {
  const { result } = params;
  // Details ride the transcript, so this carries what the result showed rather
  // than the whole run: a multi-megabyte string inlined per tool call has
  // previously OOM-evicted this gateway. The rest is in the registry and
  // `process log` pages it.
  const aggregated = [result.stdout, result.stderr].filter(Boolean).join("\n");
  return {
    status: isNodeShellFailure(result) ? "failed" : "completed",
    exitCode: result.exitCode,
    durationMs: Date.now() - params.startedAt,
    sessionId: params.sessionId,
    aggregated: capTextHead(aggregated, params.shownChars, params.storedValues),
    cwd: params.cwd,
  } satisfies ExecToolDetails;
}

type NodeShellOneOff =
  | { kind: "busy"; busyWith: NodeShellRunInFlight; cwd?: string; shell?: NodeShellRunParams["shell"] }
  | { kind: "other-shell"; requestedShell: NodeShellName; chatShell?: string; cwd?: string };

type NodeShellFallback = { busyReported?: NodeShellRunInFlight; shellMismatch?: { chatShell?: string; cwd?: string } };

/**
 * Where one command runs: the chat's own shell, or a one-off shell beside it
 * while the chat's shell is busy (1p-dev/sidekick#1) or open in another shell.
 */
type NodeShellRoute = {
  shellSessionKey: string;
  /** Present when the command runs in a one-off shell instead of the chat's own. */
  oneOff?: NodeShellOneOff;
  /**
   * The run is over on the computer, or never started there: give the chat's
   * shell back, or close the one-off shell. Only the first call does anything.
   * `closed` says a kill has closed the shell already, so a one-off shell is
   * not closed twice.
   */
  settle: (options?: { closed?: boolean }) => void;
  /**
   * The computer did not answer, so whether the chat's shell is free is not
   * known: keep it marked busy until the claim goes stale rather than send
   * the chat's next command to a shell that may still be holding this one.
   */
  keepClaim: () => void;
};

/** What one attempt came to: the tool result, or the computer saying the chat's shell is busy. */
type NodeShellAttempt =
  | { kind: "done"; result: AgentToolResult<ExecToolDetails> }
  | { kind: "retry"; fallback: NodeShellFallback; log: string; message: string; oneOff: boolean };

export async function executeNodeShellCommand(
  params: ExecuteNodeShellCommandParams,
): Promise<AgentToolResult<ExecToolDetails>> {
  const nodeId = params.node.nodeId;
  const computer = resolveShownDeviceName(params.node) ?? nodeId;
  // The computer's own gate is the boundary and refuses with these words. When
  // it has already told us the mode and its ticks, refuse in the same words
  // without a round trip -- and, more to the point, without resolving a Vault
  // reference for a command that was never going to run. Two answers admit a
  // shell since the ruling of 2026-09-07: Full access, and Change things with
  // Run commands ticked.
  const declaredMode = readSidekickModeFromCaps(params.node.caps);
  if (declaredMode && !sidekickCapsAdmitShell(params.node.caps)) {
    throw new Error(sidekickModeRefusalMessage(computer, declaredMode, params.node.platform));
  }
  const first = await attemptNodeShellCommand(params);
  if (first.kind === "done") {
    return first.result;
  }
  if (first.oneOff) {
    throw new Error(first.message);
  }
  // The computer refused at once: the chat's shell is busy with a run this
  // gateway does not hold, one started before it restarted or by another
  // caller. A busy refusal means nothing ran, so the command goes to a one-off
  // shell without any risk of running twice. Only a Sidekick that answers
  // `SIDEKICK_SHELL_BUSY` gets here; an older one holds the command instead.
  logInfo(`exec: ${nodeId} ${first.log}; running in a one-off shell`);
  const second = await attemptNodeShellCommand(params, first.fallback);
  if (second.kind === "done") {
    return second.result;
  }
  throw new Error(second.message);
}

/**
 * Decide where this command runs and take that shell, in one synchronous step.
 *
 * The chat's own shell when it is free. When this gateway has a command of the
 * chat's in flight there, or the computer has just said it is busy, a one-off
 * key of the command's own, sent with the chat shell's last known working
 * directory and shell so the command starts where the agent expects, and
 * closed with `shell.close` once the command is over. Every Sidekick released
 * gives each key its own shell, so this needs nothing new from the computer.
 */
function routeNodeShellRun(args: {
  params: ExecuteNodeShellCommandParams;
  runId: string;
  timeoutMs: number;
  fallback?: NodeShellFallback;
}): NodeShellRoute {
  const nodeId = args.params.node.nodeId;
  const chatKey = shellSessionKeyFor(args.params);
  const busyWith = args.fallback?.busyReported ?? nodeShellRunInFlight(nodeId, chatKey);
  const requestedShell = normalizeNodeShellName(args.params.requestedShell);
  const seen = lastSeenNodeShell(nodeId, chatKey);
  let settled = false;
  const oneOff: NodeShellOneOff | undefined = busyWith
    ? { kind: "busy", busyWith, cwd: seen.cwd, shell: seen.shell }
    : requestedShell && (args.fallback?.shellMismatch || (seen.shell && requestedShell !== seen.shell))
      ? {
          kind: "other-shell",
          requestedShell,
          chatShell: args.fallback?.shellMismatch?.chatShell ?? seen.shell,
          cwd: args.fallback?.shellMismatch?.cwd ?? seen.cwd,
        }
      : undefined;
  if (!oneOff) {
    const release = claimNodeShell({
      nodeId,
      shellSessionKey: chatKey,
      runId: args.runId,
      command: args.params.command,
      timeoutMs: args.timeoutMs,
    });
    return {
      shellSessionKey: chatKey,
      settle: () => {
        if (!settled) {
          settled = true;
          release();
        }
      },
      keepClaim: () => {
        settled = true;
      },
    };
  }
  const key = oneOffShellKeyFor(chatKey, args.runId);
  return {
    shellSessionKey: key,
    oneOff,
    settle: (options) => {
      if (settled) {
        return;
      }
      settled = true;
      if (!options?.closed) {
        closeOneOffShell(nodeId, key);
      }
    },
    keepClaim: () => {},
  };
}

/**
 * Close a one-off shell once its command is over. Nothing waits on it: the
 * command's result is the answer, and a close that fails leaves one idle shell
 * for the computer's own idle timeout to end.
 */
function closeOneOffShell(nodeId: string, shellSessionKey: string): void {
  void callGatewayTool(
    "node.invoke",
    { timeoutMs: MIN_INVOKE_TIMEOUT_MS },
    {
      nodeId,
      command: NODE_SHELL_CLOSE_COMMAND,
      timeoutMs: MIN_INVOKE_TIMEOUT_MS,
      params: { shellSessionKey },
      idempotencyKey: crypto.randomUUID(),
    },
  ).catch((error: unknown) => {
    logWarn(`exec: could not close the one-off shell ${shellSessionKey} on ${nodeId}: ${String(error)}`);
  });
}

const ONE_OFF_NOTE_COMMAND_CHARS = 80;
const ONE_OFF_BACKGROUND_NOTE =
  "Anything this command left running in the background ends with this shell; " +
  "start it again in the chat's own shell when that is free. ";

/**
 * What the result says when the command did not run in the chat's own shell.
 * `startsIn` is where the one-off shell starts: the workdir the agent asked for,
 * else where the chat's shell was last seen, else nowhere this gateway knows.
 */
function oneOffShellNote(computer: string, oneOff: NodeShellOneOff, startsIn: string | undefined): string {
  const start = startsIn
    ? `starting in ${startsIn}`
    : "starting in the computer's default directory, not where the chat's shell is " +
      "(this gateway does not know where that is, so an earlier cd does not apply; pass workdir to start elsewhere)";
  if (oneOff.kind === "other-shell") {
    const open = oneOff.chatShell ? `is running ${oneOff.chatShell}` : "is running another shell";
    return (
      `Ran in a one-off ${oneOff.requestedShell} shell: this chat's shell on ${computer} ${open}, ` +
      "so switching it would drop its working directory and variables. " +
      `This command got a shell of its own ${start}, closed when it ends, ` +
      "so a cd or a variable set here does not carry into the chat's shell, and variables set there are not here. " +
      ONE_OFF_BACKGROUND_NOTE +
      "The chat's shell is as it was."
    );
  }
  const busy = oneOff.busyWith;
  const command = busy.command?.trim().replace(/\s+/g, " ");
  const shown =
    command && command.length > ONE_OFF_NOTE_COMMAND_CHARS
      ? `${command.slice(0, ONE_OFF_NOTE_COMMAND_CHARS - 1)}…`
      : command;
  const since = busy.startedAt === undefined ? undefined : formatDurationCompact(Date.now() - busy.startedAt);
  // Only a run this gateway holds can be polled or stopped through `process`.
  // One from before a restart, an in-flight waiting run, or one that never
  // answered has no session here, so naming its run id leads nowhere.
  const pollable = getSession(busy.runId) !== undefined;
  const holder = pollable ? `still running session ${busy.runId}` : "still busy with an earlier command";
  return (
    `Ran in a one-off shell: this chat's shell on ${computer} is ${holder}` +
    `${since ? `, started ${since} ago` : ""}${shown ? `: ${shown}` : ""}. ` +
    `This command got a shell of its own ${start}, closed when it ends, ` +
    "so a cd or a variable set here does not carry into the chat's shell, and variables set there are not here. " +
    ONE_OFF_BACKGROUND_NOTE +
    (pollable
      ? `The chat's shell is as it was; process poll sessionId=${busy.runId} checks on what it is running.`
      : "The chat's shell is as it was. That earlier command cannot be polled or stopped from here; " +
        "later commands also run in one-off shells meanwhile, and the chat's shell is used again once it finishes " +
        "or its time limit passes.")
  );
}

function unansweredWait(error: unknown, fallbackMs: number): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const gw = /^gateway timeout after (\d+)ms/.exec(message);
  if (gw) {
    return formatDurationCompact(Number(gw[1])) ?? `${gw[1]}ms`;
  }
  const node = /did not answer within ([^.]+)/.exec(message);
  if (node) {
    return node[1].trim();
  }
  if (/node invoke timed out|gateway request timeout for node\.invoke/i.test(message)) {
    return formatDurationCompact(fallbackMs) ?? `${fallbackMs}ms`;
  }
  return undefined;
}

/**
 * The words for a shell.run the computer never answered.
 *
 * The bare gateway sentence, `gateway timeout after 10000ms`, reads as a
 * passing fault and the runtime marks it retriable, so the agent sent the same
 * command again and met the same wait (1p-dev/sidekick#1). On the chat's own
 * shell, the likeliest cause is an earlier command holding it; on a one-off
 * shell, the computer itself is asleep, offline, or slow. In both cases the
 * command may still have reached it, so the wording avoids transient phrases.
 */
function explainUnansweredRun(error: unknown, computer: string, oneOff: boolean, fallbackMs: number): unknown {
  const waited = unansweredWait(error, fallbackMs);
  if (!waited) {
    return error;
  }
  if (oneOff) {
    return new Error(
      `exec host=node: ${computer} did not answer within ${waited}. It may be asleep, offline, or slow to answer; ` +
        "this command may still have reached it, so check before sending it again or ask the person to check " +
        `${computer}.`,
    );
  }
  return new Error(
    `exec host=node: ${computer} did not answer within ${waited}. The likeliest cause is that this chat's shell there ` +
      "is still running an earlier command this gateway lost track of (for example one started before the gateway " +
      "restarted); a Sidekick from before the busy refusal holds a new command until the shell is free, so this one " +
      "may still run there by itself once that ends. Do not send it again as it is: check first, or ask the person. " +
      "Until the shell is free, this chat's next commands run in a one-off shell beside it. If nothing else is " +
      "running there, the computer may be asleep, offline, or slow to answer.",
  );
}

/** The busy refusal as the run in the way, when the computer's answer is one. */
function busyRefusal(error: NodeShellError | undefined, ok?: boolean): NodeShellRunInFlight | undefined {
  if (ok === true || error?.code !== NODE_SHELL_BUSY_CODE) {
    return undefined;
  }
  const runId = typeof error.details?.runId === "string" ? error.details.runId.trim() : "";
  const runningMs = typeof error.details?.runningMs === "number" ? error.details.runningMs : undefined;
  return {
    runId: runId || "unknown",
    startedAt: runningMs === undefined ? undefined : Date.now() - runningMs,
  };
}

function oneOffRetryAttempt(args: {
  error: NodeShellError | undefined;
  ok: boolean | undefined;
  shellName?: string;
  cwd?: string;
  requestedShell?: NodeShellName;
  chatShell: { nodeId: string; key: string } | null;
}): Extract<NodeShellAttempt, { kind: "retry" }> | undefined {
  const busyWith = busyRefusal(args.error, args.ok);
  if (busyWith) {
    return {
      kind: "retry",
      fallback: { busyReported: busyWith },
      log: `says the chat's shell is busy with run ${busyWith.runId}`,
      message: nodeShellRefusal(args.error, args.ok) ?? NODE_SHELL_BUSY_CODE,
      oneOff: !args.chatShell,
    };
  }
  if (!args.requestedShell || args.ok === true || args.error?.code !== NODE_SHELL_MISMATCH_CODE) {
    return undefined;
  }
  const running = normalizeNodeShellName(args.shellName);
  const chatShellName = running && running !== args.requestedShell ? running : undefined;
  if (args.chatShell && (chatShellName || args.cwd)) {
    rememberNodeShell(args.chatShell.nodeId, args.chatShell.key, { cwd: args.cwd, shell: chatShellName });
  }
  return {
    kind: "retry",
    fallback: { shellMismatch: { chatShell: chatShellName, cwd: args.cwd } },
    log: `chat shell is running ${chatShellName ?? "another shell"}`,
    message: nodeShellRefusal(args.error, args.ok) ?? NODE_SHELL_MISMATCH_CODE,
    oneOff: !args.chatShell,
  };
}

async function attemptNodeShellCommand(
  params: ExecuteNodeShellCommandParams,
  fallback?: NodeShellFallback,
): Promise<NodeShellAttempt> {
  const nodeId = params.node.nodeId;
  const computer = resolveShownDeviceName(params.node) ?? nodeId;
  const limits = resolveNodeOutputLimits(params.nodeOutput);
  // Three different numbers, deliberately: the computer caps the run at the
  // wire clamp, the registry keeps `retainChars` of what arrives, and the
  // result shows `shownChars` of that (bash-tools.exec-node-output.ts).
  const wireClampBytes = resolveNodeWireClampBytes(params.requestedOutputChars);
  const shownChars = Math.min(params.requestedOutputChars ?? limits.shownChars, wireClampBytes);
  const runId = createSessionSlug(isExecWakeIdTaken);
  // Whole milliseconds: the node.invoke schema takes an integer, and a
  // fractional timeout would be refused at the gateway rather than on the wire.
  const timeoutMs = Math.max(
    1_000,
    Math.floor((typeof params.timeoutSec === "number" ? params.timeoutSec : params.defaultTimeoutSec) * 1000),
  );
  const invokeTimeoutMs = params.startRequested
    ? Math.min(START_WAIT_MAX_MS, Math.max(START_WAIT_MIN_MS, params.yieldWindowMs ?? 0))
    : Math.max(MIN_INVOKE_TIMEOUT_MS, timeoutMs + INVOKE_TIMEOUT_MARGIN_MS);
  const requestedShell = normalizeNodeShellName(params.requestedShell);
  const effectiveShell = requestedShell ?? lastSeenNodeShell(nodeId, shellSessionKeyFor(params))?.shell;
  const runNoticeSecrets = prepareNodeShellRunNoticeSecrets({
    node: params.node,
    command: params.command,
    env: params.env,
    shell: effectiveShell,
    sessionKey: params.sessionKey,
  });
  let vaultSecrets: NodeShellSecrets | null;
  try {
    vaultSecrets = await prepareNodeShellSecrets({
      node: params.node,
      command: params.command,
      env: params.env,
      shell: effectiveShell,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      workspaceRoot: params.vaultWorkspaceRoot,
    });
  } catch (error) {
    runNoticeSecrets?.forget();
    throw error;
  }
  const secrets = mergeNodeShellSecrets(vaultSecrets, runNoticeSecrets);

  // Nothing is awaited from here to the invoke, so asking whether the chat's
  // shell is busy and taking it are one step: two commands from one chat
  // cannot both take it.
  const route = routeNodeShellRun({ params, runId, timeoutMs, fallback });
  const chatShell = route.oneOff ? null : { nodeId, key: route.shellSessionKey };

  const closeShell = () =>
    callGatewayTool(
      "node.invoke",
      { timeoutMs: MIN_INVOKE_TIMEOUT_MS },
      {
        nodeId,
        command: NODE_SHELL_CLOSE_COMMAND,
        timeoutMs: MIN_INVOKE_TIMEOUT_MS,
        params: { shellSessionKey: route.shellSessionKey },
        idempotencyKey: crypto.randomUUID(),
      },
    );
  const remoteKill = async () => {
    await closeShell();
    route.settle({ closed: true });
    return {
      ok: true,
      message: route.oneOff
        ? `Closed the one-off shell this command ran in on ${computer}; the chat's own shell was not touched.`
        : `Closed the shell session on ${computer}. ` +
          "shell.close ends the whole shell, so the running command stopped and the next command starts in a fresh shell with the working directory reset.",
    };
  };

  // The route is taken, so every way out of here ends it: this block is the
  // steps before the invoke, and a throw in it means nothing reached the
  // computer. There is no run to stop and no one-off shell to close, so the
  // chat's shell is given back and a one-off key is dropped without a close.
  let warnings: string[];
  let invokeParams: NodeShellRunParams;
  let held: HeldNodeShellRun | null;
  try {
    params.signal?.throwIfAborted();
    const workdir = params.requestedWorkdir?.trim() || route.oneOff?.cwd || undefined;
    warnings = route.oneOff ? [oneOffShellNote(computer, route.oneOff, workdir), ...params.warnings] : params.warnings;
    invokeParams = {
      runId,
      command: params.command,
      shellSessionKey: route.shellSessionKey,
      shell: requestedShell ?? (route.oneOff?.kind === "busy" ? route.oneOff.shell : undefined),
      mode: params.startRequested ? "start" : "run",
      cwd: workdir,
      env: params.env && Object.keys(params.env).length > 0 ? params.env : undefined,
      timeoutMs,
      maxOutputBytes: wireClampBytes,
      secrets: secrets?.substitutions, // secret-scan-ok: the wire field, a reference to values held elsewhere
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    };

    // This chat is now one of the conversations driving that computer, which is
    // what makes it worth telling when the computer changes mode underneath it
    // (`infra/node-usage.ts`).
    recordNodeUse({ nodeId, sessionKey: params.sessionKey });

    // Non-null exactly when the run streams, and taken before the invoke so an
    // exit that beats the acknowledgement is still ours (`holdNodeShellRun`).
    held = params.startRequested ? holdNodeShellRun(runId) : null;
  } catch (error) {
    route.settle({ closed: true });
    secrets?.forget();
    await secrets?.release();
    throw error;
  }

  let payload: unknown;
  const call = invokeShell({ nodeId, command: NODE_SHELL_RUN_COMMAND, invokeParams, timeoutMs: invokeTimeoutMs });
  try {
    payload = await untilStopped(call, params.signal);
  } catch (error) {
    if (params.signal?.aborted) {
      held?.release();
      void endStoppedRun({
        runId,
        nodeId,
        call,
        streams: params.startRequested,
        close: closeShell,
        onEnded: () => route.settle({ closed: true }),
        onLeft: route.keepClaim,
      });
      await secrets?.release();
      throw error;
    }
    // The route first, so nothing below can leave it open.
    const explained = explainUnansweredRun(error, computer, Boolean(route.oneOff), invokeTimeoutMs);
    if (explained !== error || String(error).includes(RUN_LEFT_CODE)) {
      // Unanswered: the shell may well be holding this command, so it stays
      // marked busy and the chat's next command goes to a one-off shell.
      route.keepClaim();
    } else {
      route.settle();
    }
    held?.release();
    await secrets?.release();
    throw explained;
  } finally {
    // The values are on the wire; nothing here needs them again.
    secrets?.forget();
  }

  if (held) {
    return await handleStartedRun({
      params: { ...params, warnings },
      runId,
      payload,
      secrets,
      remoteKill,
      limits,
      shownChars,
      wireClampBytes,
      held,
      route,
      chatShell,
    });
  }

  // A waiting run is over on the computer once it has answered.
  route.settle();
  const result = parseNodeShellRunResult(payload);
  await secrets?.release();
  if (!result) {
    throw new Error(`exec host=node: ${nodeId} returned an invalid shell.run result.`);
  }
  const retry = oneOffRetryAttempt({
    error: result.error,
    ok: result.ok,
    shellName: result.shell.name,
    cwd: result.session.cwd,
    requestedShell,
    chatShell,
  });
  if (retry) {
    return retry;
  }
  const scrubbedMatches = scrubResultStreams(result, secrets);
  const refusal = nodeShellRefusal(result.error, result.ok);
  if (refusal) {
    const out = result.stdout.trimEnd();
    const err = result.stderr.trimEnd();
    if (!out && !err) {
      throw new Error(refusal);
    }
    const budget = splitShownBudget(out.length, err.length, shownChars);
    const parts = [refusal];
    if (out) {
      parts.push(`stdout:\n${capTextHead(out, budget.stdout, params.storedValues)}`);
    }
    if (err) {
      parts.push(`stderr:\n${capTextHead(err, budget.stderr, params.storedValues)}`);
    }
    throw new Error(parts.join("\n\n"));
  }
  if (chatShell) {
    rememberNodeShell(chatShell.nodeId, chatShell.key, { cwd: result.session.cwd, shell: result.shell.name });
  }
  const session = createNodeShellSession({
    runId,
    command: params.command,
    cwd: result.session.cwd ?? invokeParams.cwd,
    maxOutputChars: limits.retainChars,
    retainMs: limits.retainMs,
    sessionKey: params.sessionKey,
    scopeKey: params.scopeKey,
    notifyOnExit: false,
    ...(params.origin ? { origin: params.origin } : {}),
    remoteKill,
    storedValues: params.storedValues,
  });
  appendOutput(session, "stdout", result.stdout);
  appendOutput(session, "stderr", result.stderr);
  const failed = isNodeShellFailure(result);
  markExited(session, result.exitCode, null, failed ? "failed" : "completed", nodeShellExitFailure(result));
  const text = buildNodeShellResultText({
    result,
    sessionId: runId,
    substitutedRefs: secrets?.itemIds ?? [],
    substitutedRunNoticeRefs: secrets?.noticeIds ?? [],
    scrubbedMatches,
    storedValues: params.storedValues,
    limits: {
      shownChars,
      retainChars: limits.retainChars,
      retainMs: limits.retainMs,
      wireClampBytes,
    },
    warningText: warnings.join("\n"),
  });
  return {
    kind: "done",
    result: {
      content: [{ type: "text", text }],
      details: detailsFor({
        result,
        sessionId: runId,
        startedAt: session.startedAt,
        shownChars,
        storedValues: params.storedValues,
        cwd: session.cwd,
      }),
    },
  };
}

/** What the computer reported when the run ended, and what the chat owes for it. */
type NodeShellRunEnd = {
  outcome: ExecProcessOutcome;
  /** The `shell.exit` payload parsed, or null when it could not be read. */
  result: NodeShellRunResult | null;
  scrubbedMatches: number;
};

/** A started run with its registry session and the promise of how it ended. */
type ListeningRun = { session: ProcessSession; completion: Promise<NodeShellRunEnd> };

/**
 * Give a started run its registry session and its exit listener. Once the
 * listener is attached the exit settles the route; before that, a throw here
 * leaves a run nobody hears, which the caller stops (`stopUnlistenedRun`).
 */
function listenToStartedRun(args: {
  ack: NodeShellStartAck;
  params: ExecuteNodeShellCommandParams;
  runId: string;
  secrets: NodeShellCombinedSecrets | null; // secret-scan-ok: a type, not a value
  held: HeldNodeShellRun;
  route: NodeShellRoute;
  chatShell: { nodeId: string; key: string } | null;
  limits: NodeOutputLimits;
  remoteKill: NonNullable<ProcessSession["remoteKill"]>;
}): ListeningRun {
  const { ack, params, runId, secrets, held, route, chatShell, limits, remoteKill } = args;
  if (chatShell) {
    rememberNodeShell(chatShell.nodeId, chatShell.key, { cwd: ack.session.cwd, shell: ack.shell?.name });
  }
  const session = createNodeShellSession({
    runId,
    command: params.command,
    cwd: ack.session.cwd ?? params.requestedWorkdir?.trim(),
    maxOutputChars: limits.retainChars,
    retainMs: limits.retainMs,
    sessionKey: params.sessionKey,
    scopeKey: params.scopeKey,
    notifyOnExit: params.notifyOnExit,
    ...(params.origin ? { origin: params.origin } : {}),
    remoteKill,
    storedValues: params.storedValues,
  });

  const values = secrets?.values ?? [];
  // One scrubber per stream, because a value can straddle two chunks.
  const scrubbers = {
    stdout: createStreamScrubber(values),
    stderr: createStreamScrubber(values),
  } as const;
  let streamed = false;
  let resolveEnd!: (end: NodeShellRunEnd) => void;
  const completion = new Promise<NodeShellRunEnd>((resolve) => {
    resolveEnd = resolve;
  });
  // Attached outside the promise's executor: `attach` replays what arrived
  // before the ack, and a throw there has to reach the caller, which stops the
  // run, rather than vanish as a rejected promise.
  held.attach({
    onOutput: (stream, chunk) => {
      streamed = true;
      appendOutput(session, stream, scrubbers[stream].push(chunk));
    },
    onExit: (exitPayload) => {
      held.release();
      // The run is over on the computer: the chat's shell is free again, or
      // the one-off shell it had is closed.
      route.settle();
      void secrets?.release();
      const result = parseNodeShellRunResult(exitPayload);
      if (result && chatShell) {
        rememberNodeShell(chatShell.nodeId, chatShell.key, { cwd: result.session.cwd, shell: result.shell.name });
      }
      // In place, so the error message a failure reports is scrubbed too and
      // the streams below are the scrubbed ones.
      const scrubbedMatches = result ? scrubResultStreams(result, secrets) : 0;
      const failed = isNodeShellFailure(result);
      const exitFailure = nodeShellExitFailure(result);
      for (const stream of ["stdout", "stderr"] as const) {
        appendOutput(session, stream, scrubbers[stream].flush());
      }
      if (result && !streamed) {
        // A companion that streamed nothing still has to report the run, so
        // the final payload is the only copy of the output there is.
        for (const stream of ["stdout", "stderr"] as const) {
          appendOutput(session, stream, result[stream]);
        }
      }
      markExited(session, result?.exitCode ?? null, null, failed ? "failed" : "completed", exitFailure);
      logInfo(`exec: node shell run ${runId} finished on ${params.node.nodeId} (${failed ? "failed" : "completed"})`);
      const durationMs = Date.now() - session.startedAt;
      resolveEnd({
        result,
        scrubbedMatches,
        outcome: failed
          ? {
              status: "failed",
              exitCode: result?.exitCode ?? null,
              exitSignal: null,
              durationMs,
              aggregated: session.aggregated,
              timedOut: result?.timedOut === true,
              failureKind: exitFailure?.kind ?? "runtime-error",
              reason: exitFailure?.reason ?? "the command exited with a non-zero code",
            }
          : {
              status: "completed",
              exitCode: result?.exitCode ?? 0,
              exitSignal: null,
              durationMs,
              aggregated: session.aggregated,
              timedOut: false,
            },
      });
    },
  });
  return { session, completion };
}

/**
 * A run the computer started and this gateway could not follow: close the shell
 * it runs in, so it does not carry on with nobody listening, and say so.
 *
 * Leaving it would be the worse failure. The run is going, and the chat's shell
 * is busy with it: an old Sidekick queues the chat's next command behind it, and
 * an exit nobody holds is dropped. Stopping it is what `process kill` does
 * (`shell.close`), and it costs the chat's shell its state, which is what the
 * words say. A one-off shell has no state worth keeping, so it is closed too.
 *
 * The cause stays in the log and on `cause`, not in the words: it is an
 * internal fault, and its text could read to the error classifier as a passing
 * fault the agent is then told to retry. The agent is told the facts instead,
 * and that the command may have done part of its work.
 *
 * When the close itself fails the run may still be going. The chat's shell then
 * stays claimed until the claim goes stale, so its next command goes to a
 * one-off shell rather than behind this one, as for an unanswered start.
 */
async function stopUnlistenedRun(args: {
  cause: unknown;
  runId: string;
  nodeId: string;
  computer: string;
  held: HeldNodeShellRun;
  route: NodeShellRoute;
  secrets: NodeShellCombinedSecrets | null; // secret-scan-ok: a type, not a value
  remoteKill: () => Promise<unknown>;
}): Promise<Error> {
  const { cause, runId, nodeId, computer, held, route, secrets } = args;
  logWarn(`exec: could not follow run ${runId} on ${nodeId} after it started, so stopping it: ${String(cause)}`);
  // The agent is never told this id, so the run leaves no session behind, and
  // the exit the close causes is dropped as it was before the run was held.
  held.release();
  deleteSession(runId);
  try {
    // Closes the key and ends the route, with the close already done.
    await args.remoteKill();
  } catch (closeError) {
    logWarn(`exec: could not stop run ${runId} on ${nodeId}: ${String(closeError)}`);
    if (route.oneOff) {
      route.settle();
    } else {
      route.keepClaim();
    }
    return new Error(
      `exec host=node: the command started on ${computer}, but this gateway failed while starting to follow it, ` +
        "and it could not be stopped either, so it may still be running " +
        (route.oneOff
          ? "there in a one-off shell of its own, which leaves this chat's own shell as it was. "
          : "in this chat's shell there, with nobody listening for its result. " +
            "Until that shell is free, this chat's next commands run in a one-off shell beside it. ") +
        "Do not send the command again as it is: check first, or ask the person.",
      { cause },
    );
  } finally {
    await secrets?.release();
  }
  return new Error(
    `exec host=node: the command started on ${computer}, but this gateway failed while starting to follow it. ` +
      (route.oneOff
        ? "The command was stopped and the one-off shell it ran in was closed; this chat's own shell was not touched. "
        : "The command was stopped and this chat's shell there was reset: it starts again in a fresh shell, " +
          "with its working directory and variables back to the start. ") +
      "Whatever the command did before it stopped stays done, so check before sending it again.",
    { cause },
  );
}

async function handleStartedRun(args: {
  params: ExecuteNodeShellCommandParams;
  runId: string;
  payload: unknown;
  secrets: NodeShellCombinedSecrets | null; // secret-scan-ok: a type, not a value
  remoteKill: NonNullable<ProcessSession["remoteKill"]>;
  limits: NodeOutputLimits;
  shownChars: number;
  wireClampBytes: number;
  held: HeldNodeShellRun;
  route: NodeShellRoute;
  /** The chat's own shell, when the run is in it rather than in a one-off shell. */
  chatShell: { nodeId: string; key: string } | null;
}): Promise<NodeShellAttempt> {
  const { params, runId, secrets, held, route, chatShell } = args;
  const ack = parseNodeShellStartAck(args.payload);
  const startedFlag = ack?.started === true ? true : undefined;
  const refusal = nodeShellRefusal(ack?.error, startedFlag);
  if (refusal || !ack?.started) {
    held.release();
    route.settle();
    await secrets?.release();
  }
  const retry = oneOffRetryAttempt({
    error: ack?.error,
    ok: startedFlag,
    shellName: ack?.shell?.name,
    cwd: ack?.session.cwd,
    requestedShell: normalizeNodeShellName(params.requestedShell),
    chatShell,
  });
  if (retry) {
    return retry;
  }
  if (refusal) {
    throw new Error(refusal);
  }
  if (!ack?.started) {
    throw new Error(
      `exec host=node: ${params.node.nodeId} did not start the command` +
        (ack?.error?.message ? ` (${ack.error.message})` : "."),
    );
  }
  // The computer has the command and nothing here listens to it yet. A throw
  // before the exit listener is attached would leave it running unheard, so
  // that window stops the run instead of leaving the chat's shell claimed.
  let listening: ListeningRun;
  try {
    listening = listenToStartedRun({
      ack,
      params,
      runId,
      secrets,
      held,
      route,
      chatShell,
      limits: args.limits,
      remoteKill: args.remoteKill,
    });
  } catch (error) {
    throw await stopUnlistenedRun({
      cause: error,
      runId,
      nodeId: params.node.nodeId,
      computer: resolveShownDeviceName(params.node) ?? params.node.nodeId,
      held,
      route,
      secrets,
      remoteKill: args.remoteKill,
    });
  }
  const { session, completion } = listening;

  // `yieldMs` means "wait this long for the command, then background it" --
  // that is what it does on the gateway host, and the window arrives here
  // already clamped by the same call (`bash-tools.exec.ts`). Without the wait
  // every yielding call on a paired computer came back "running", a 200ms
  // command included, and the agent learnt the exit only from the callback
  // after its turn or by polling the registry.
  const yieldWindowMs = params.yieldWindowMs ?? 0;
  let end: NodeShellRunEnd | null = null;
  try {
    end = yieldWindowMs > 0 ? await untilStopped(settleWithin(completion, yieldWindowMs), params.signal) : null;
  } catch (error) {
    // Stopped inside the window, before the command was left to run on: it ends too, and its exit wakes nobody.
    session.notifyOnExit = false;
    void args.remoteKill().catch((closeError: unknown) => {
      logWarn(`exec: could not stop run ${runId} on ${params.node.nodeId}: ${String(closeError)}`);
    });
    throw error;
  }
  if (end) {
    if (!end.result) {
      // The run is over and whatever it sent is in the registry, but there is
      // no readable report to turn into a finished result. The synchronous
      // path refuses an unreadable result the same way.
      throw new Error(
        `exec host=node: ${params.node.nodeId} sent an unreadable shell.exit for run ${runId}. ` +
          `Whatever output arrived is in process log sessionId=${runId}.`,
      );
    }
    return {
      kind: "done",
      result: {
        content: [
          {
            type: "text",
            text: buildNodeShellResultText({
              result: end.result,
              sessionId: runId,
              substitutedRefs: secrets?.itemIds ?? [],
              substitutedRunNoticeRefs: secrets?.noticeIds ?? [],
              scrubbedMatches: end.scrubbedMatches,
              storedValues: params.storedValues,
              limits: {
                shownChars: args.shownChars,
                retainChars: args.limits.retainChars,
                retainMs: args.limits.retainMs,
                wireClampBytes: args.wireClampBytes,
              },
              warningText: params.warnings.join("\n"),
            }),
          },
        ],
        details: detailsFor({
          result: end.result,
          sessionId: runId,
          startedAt: session.startedAt,
          shownChars: args.shownChars,
          storedValues: params.storedValues,
          // The run may have moved since it started; the computer's own last word
          // on the working directory is the one the result text quotes.
          cwd: end.result.session.cwd ?? session.cwd,
        }),
      },
    };
  }
  if (params.notifyOnExit) {
    registerExecCompletionCallback({ session, completion: completion.then((finished) => finished.outcome) });
  }

  return {
    kind: "done",
    result: {
      content: [
        {
          type: "text",
          text: buildNodeShellStartedText({
            sessionId: runId,
            computerName: resolveShownDeviceName(params.node) ?? params.node.nodeId,
            shell: ack.shell,
            session: ack.session,
            substitutedRefs: secrets?.itemIds ?? [],
            substitutedRunNoticeRefs: secrets?.noticeIds ?? [],
            retainMs: args.limits.retainMs,
            warningText: params.warnings.join("\n"),
          }),
        },
      ],
      details: {
        status: "running",
        sessionId: runId,
        startedAt: session.startedAt,
        cwd: session.cwd,
      } satisfies ExecToolDetails,
    },
  };
}

export { NODE_SHELL_MODE_REFUSED_CODE };
