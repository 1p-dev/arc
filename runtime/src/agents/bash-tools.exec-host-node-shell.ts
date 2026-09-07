import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { NODE_SHELL_CLOSE_COMMAND, NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import { registerNodeShellRun } from "../infra/node-shell-runs.js";
import { recordNodeUse } from "../infra/node-usage.js";
import { readRiderModeFromCaps, riderCapsAdmitShell, riderModeRefusalMessage } from "../infra/rider-mode.js";
import { logInfo } from "../logger.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { createStreamScrubber, scrubExactValues } from "../vault/exact-scrub.js";
import {
  addSession,
  createSessionSlug,
  appendOutput,
  markExited,
  type ProcessSession,
} from "./bash-process-registry.js";
import {
  type NodeOutputConfig,
  type NodeOutputLimits,
  resolveNodeOutputLimits,
  resolveNodeWireClampBytes,
} from "./bash-tools.exec-node-output.js";
import {
  NODE_SHELL_MODE_REFUSED_CODE,
  nodeShellRefusal,
  normalizeNodeShellName,
  parseNodeShellRunResult,
  parseNodeShellStartAck,
  type NodeShellRunParams,
  type NodeShellRunResult,
} from "./bash-tools.exec-node-shell-contract.js";
import { buildNodeShellResultText, buildNodeShellStartedText } from "./bash-tools.exec-node-shell-result.js";
import { prepareNodeShellSecrets, type NodeShellSecrets } from "./bash-tools.exec-node-shell-vault.js";
import { registerExecCompletionCallback, type ExecProcessOutcome } from "./bash-tools.exec-runtime.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import { callGatewayTool } from "./tools/gateway.js";

/**
 * `exec host=node` against an Easy Rider computer.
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
  warnings: string[];
};

const MIN_INVOKE_TIMEOUT_MS = 10_000;
const INVOKE_TIMEOUT_MARGIN_MS = 5_000;

function shellSessionKeyFor(params: ExecuteNodeShellCommandParams): string {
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

function createNodeShellSession(params: {
  runId: string;
  command: string;
  cwd?: string;
  maxOutputChars: number;
  retainMs: number;
  sessionKey?: string;
  scopeKey?: string;
  notifyOnExit: boolean;
  remoteKill?: ProcessSession["remoteKill"];
}): ProcessSession {
  const session: ProcessSession = {
    id: params.runId,
    command: params.command,
    scopeKey: params.scopeKey,
    sessionKey: params.sessionKey,
    notifyOnExit: params.notifyOnExit,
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

function scrubResultStreams(result: NodeShellRunResult, secrets: NodeShellSecrets | null): number {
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

function detailsFor(params: {
  result: NodeShellRunResult;
  sessionId: string;
  startedAt: number;
  shownChars: number;
  cwd?: string;
}): ExecToolDetails {
  const { result } = params;
  // Details ride the transcript, so this carries what the result showed rather
  // than the whole run: a multi-megabyte string inlined per tool call is the
  // shape that has evicted this gateway before (engram/events/2026/08/11.md).
  // The rest is in the registry and `process log` pages it.
  const aggregated = [result.stdout, result.stderr].filter(Boolean).join("\n");
  return {
    status: result.timedOut || (result.exitCode !== null && result.exitCode !== 0) ? "failed" : "completed",
    exitCode: result.exitCode,
    durationMs: Date.now() - params.startedAt,
    sessionId: params.sessionId,
    aggregated: aggregated.length > params.shownChars ? aggregated.slice(0, params.shownChars) : aggregated,
    cwd: params.cwd,
  } satisfies ExecToolDetails;
}

export async function executeNodeShellCommand(
  params: ExecuteNodeShellCommandParams,
): Promise<AgentToolResult<ExecToolDetails>> {
  const nodeId = params.node.nodeId;
  const computer = params.node.displayName ?? nodeId;
  // The computer's own gate is the boundary and refuses with these words. When
  // it has already told us the mode and its ticks, refuse in the same words
  // without a round trip -- and, more to the point, without resolving a Vault
  // reference for a command that was never going to run. Two answers admit a
  // shell since the ruling of 2026-09-07: Full access, and Change things with
  // Run commands ticked.
  const declaredMode = readRiderModeFromCaps(params.node.caps);
  if (declaredMode && !riderCapsAdmitShell(params.node.caps)) {
    throw new Error(riderModeRefusalMessage(computer, declaredMode));
  }
  const limits = resolveNodeOutputLimits(params.nodeOutput);
  // Three different numbers, deliberately: the computer caps the run at the
  // wire clamp, the registry keeps `retainChars` of what arrives, and the
  // result shows `shownChars` of that (bash-tools.exec-node-output.ts).
  const wireClampBytes = resolveNodeWireClampBytes(params.requestedOutputChars);
  const shownChars = Math.min(params.requestedOutputChars ?? limits.shownChars, wireClampBytes);
  const runId = createSessionSlug();
  // Whole milliseconds: the node.invoke schema takes an integer, and a
  // fractional timeout would be refused at the gateway rather than on the wire.
  const timeoutMs = Math.max(
    1_000,
    Math.floor((typeof params.timeoutSec === "number" ? params.timeoutSec : params.defaultTimeoutSec) * 1000),
  );
  const invokeTimeoutMs = params.startRequested
    ? MIN_INVOKE_TIMEOUT_MS
    : Math.max(MIN_INVOKE_TIMEOUT_MS, timeoutMs + INVOKE_TIMEOUT_MARGIN_MS);
  const secrets = await prepareNodeShellSecrets({
    node: params.node,
    command: params.command,
    env: params.env,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    workspaceRoot: params.vaultWorkspaceRoot,
  });

  const invokeParams: NodeShellRunParams = {
    runId,
    command: params.command,
    shellSessionKey: shellSessionKeyFor(params),
    shell: normalizeNodeShellName(params.requestedShell),
    mode: params.startRequested ? "start" : "run",
    cwd: params.requestedWorkdir?.trim() || undefined,
    env: params.env && Object.keys(params.env).length > 0 ? params.env : undefined,
    timeoutMs,
    maxOutputBytes: wireClampBytes,
    secrets: secrets?.substitutions,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  };

  const remoteKill = async () => {
    await callGatewayTool(
      "node.invoke",
      { timeoutMs: MIN_INVOKE_TIMEOUT_MS },
      {
        nodeId,
        command: NODE_SHELL_CLOSE_COMMAND,
        params: { shellSessionKey: invokeParams.shellSessionKey },
        idempotencyKey: crypto.randomUUID(),
      },
    );
    return {
      ok: true,
      message:
        `Closed the shell session on ${computer}. ` +
        "shell.close ends the whole shell, so the running command stopped and the next command starts in a fresh shell with the working directory reset.",
    };
  };

  // This chat is now one of the conversations driving that computer, which is
  // what makes it worth telling when the computer changes mode underneath it
  // (`infra/node-usage.ts`).
  recordNodeUse({ nodeId, sessionKey: params.sessionKey });

  let payload: unknown;
  try {
    payload = await invokeShell({ nodeId, command: NODE_SHELL_RUN_COMMAND, invokeParams, timeoutMs: invokeTimeoutMs });
  } catch (error) {
    await secrets?.release();
    throw error;
  } finally {
    // The values are on the wire; nothing here needs them again.
    secrets?.forget();
  }

  if (params.startRequested) {
    return await handleStartedRun({ params, runId, payload, secrets, remoteKill, limits, wireClampBytes });
  }

  const result = parseNodeShellRunResult(payload);
  await secrets?.release();
  if (!result) {
    throw new Error(`exec host=node: ${nodeId} returned an invalid shell.run result.`);
  }
  const refusal = nodeShellRefusal(result.error, result.ok);
  if (refusal) {
    throw new Error(refusal);
  }
  const scrubbedMatches = scrubResultStreams(result, secrets);
  const session = createNodeShellSession({
    runId,
    command: params.command,
    cwd: result.session.cwd ?? invokeParams.cwd,
    maxOutputChars: limits.retainChars,
    retainMs: limits.retainMs,
    sessionKey: params.sessionKey,
    scopeKey: params.scopeKey,
    notifyOnExit: false,
    remoteKill,
  });
  appendOutput(session, "stdout", result.stdout);
  appendOutput(session, "stderr", result.stderr);
  markExited(
    session,
    result.exitCode,
    null,
    result.timedOut || (result.exitCode !== null && result.exitCode !== 0) ? "failed" : "completed",
  );
  const text = buildNodeShellResultText({
    result,
    sessionId: runId,
    substitutedRefs: secrets?.itemIds ?? [],
    scrubbedMatches,
    limits: {
      shownChars,
      retainChars: limits.retainChars,
      retainMs: limits.retainMs,
      wireClampBytes,
    },
    warningText: params.warnings.join("\n"),
  });
  return {
    content: [{ type: "text", text }],
    details: detailsFor({ result, sessionId: runId, startedAt: session.startedAt, shownChars, cwd: session.cwd }),
  };
}

async function handleStartedRun(args: {
  params: ExecuteNodeShellCommandParams;
  runId: string;
  payload: unknown;
  secrets: NodeShellSecrets | null;
  remoteKill: ProcessSession["remoteKill"];
  limits: NodeOutputLimits;
  wireClampBytes: number;
}): Promise<AgentToolResult<ExecToolDetails>> {
  const { params, runId, secrets } = args;
  const ack = parseNodeShellStartAck(args.payload);
  const refusal = nodeShellRefusal(ack?.error, ack?.started === true ? true : undefined);
  if (refusal) {
    await secrets?.release();
    throw new Error(refusal);
  }
  if (!ack?.started) {
    await secrets?.release();
    throw new Error(
      `exec host=node: ${params.node.nodeId} did not start the command` +
        (ack?.error?.message ? ` (${ack.error.message})` : "."),
    );
  }
  const session = createNodeShellSession({
    runId,
    command: params.command,
    cwd: ack.session.cwd ?? params.requestedWorkdir?.trim(),
    maxOutputChars: args.limits.retainChars,
    retainMs: args.limits.retainMs,
    sessionKey: params.sessionKey,
    scopeKey: params.scopeKey,
    notifyOnExit: params.notifyOnExit,
    remoteKill: args.remoteKill,
  });

  const values = secrets?.values ?? [];
  // One scrubber per stream, because a value can straddle two chunks.
  const scrubbers = {
    stdout: createStreamScrubber(values),
    stderr: createStreamScrubber(values),
  } as const;
  let streamed = false;
  const completion = new Promise<ExecProcessOutcome>((resolve) => {
    const release = registerNodeShellRun(runId, {
      onOutput: (stream, chunk) => {
        streamed = true;
        appendOutput(session, stream, scrubbers[stream].push(chunk));
      },
      onExit: (exitPayload) => {
        release();
        void secrets?.release();
        const result = parseNodeShellRunResult(exitPayload);
        const failed = !result || result.timedOut || (result.exitCode !== null && result.exitCode !== 0);
        for (const stream of ["stdout", "stderr"] as const) {
          appendOutput(session, stream, scrubbers[stream].flush());
        }
        if (result && !streamed) {
          // A companion that streamed nothing still has to report the run, so
          // the final payload is the only copy of the output there is.
          for (const stream of ["stdout", "stderr"] as const) {
            const scrubbed = scrubExactValues(result[stream], values);
            appendOutput(session, stream, scrubbed.text);
          }
        }
        markExited(session, result?.exitCode ?? null, null, failed ? "failed" : "completed");
        logInfo(`exec: node shell run ${runId} finished on ${params.node.nodeId} (${failed ? "failed" : "completed"})`);
        const durationMs = Date.now() - session.startedAt;
        resolve(
          failed
            ? {
                status: "failed",
                exitCode: result?.exitCode ?? null,
                exitSignal: null,
                durationMs,
                aggregated: session.aggregated,
                timedOut: result?.timedOut === true,
                failureKind: "runtime-error",
                reason:
                  result?.error?.message ??
                  (result?.timedOut === true
                    ? "the command timed out on the computer"
                    : "the command exited with a non-zero code"),
              }
            : {
                status: "completed",
                exitCode: result?.exitCode ?? 0,
                exitSignal: null,
                durationMs,
                aggregated: session.aggregated,
                timedOut: false,
              },
        );
      },
    });
  });
  if (params.notifyOnExit) {
    registerExecCompletionCallback({ session, completion });
  }

  return {
    content: [
      {
        type: "text",
        text: buildNodeShellStartedText({
          sessionId: runId,
          computerName: params.node.displayName ?? params.node.nodeId,
          shell: ack.shell,
          session: ack.session,
          substitutedRefs: secrets?.itemIds ?? [],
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
  };
}

export { NODE_SHELL_MODE_REFUSED_CODE };
