import type {
  ExecApprovalLimitReset,
  ExecApprovalTurnOn,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import { DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS, DEFAULT_APPROVAL_TIMEOUT_MS } from "./bash-tools.exec-runtime.js";
import { callGatewayTool } from "./tools/gateway.js";

export type RequestExecApprovalDecisionParams = {
  id: string;
  command?: string;
  commandArgv?: string[];
  systemRunPlan?: SystemRunApprovalPlan;
  env?: Record<string, string>;
  cwd: string;
  nodeId?: string;
  host: "gateway" | "node";
  security: ExecSecurity;
  ask: ExecAsk;
  agentId?: string;
  resolvedPath?: string;
  /**
   * Whether an Always allow would stop the identical command asking, as the
   * host worked it out (`planAllowAlways`, #792). The card offers the button
   * only when this is true; left out, the gateway judges by its own rule.
   */
  alwaysAllowPersists?: boolean;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  /** The turn was the operator's own (`senderIsOwner`): the question may go into that chat. */
  turnSourceOwner?: boolean;
  /**
   * The chat the card is raised in when it is not the run's own: the
   * operator's chat that started a teammate whose run has nobody to ask
   * (`exec-approval-lead.ts`). `sessionKey` stays the run's.
   */
  askSessionKey?: string;
  /**
   * A take-on card (`tools/policy/take-on-card.ts`): the card shows the whole
   * command open, and its approve stays off until it has been seen.
   */
  openCommand?: boolean;
  /** With `openCommand`: the card asks to use a provider's limit reset, and draws this beside its sentence. */
  limitReset?: ExecApprovalLimitReset;
  /** With `openCommand`: only the operator may approve directly in Arc, never through an app. */
  operatorOnly?: boolean;
  /** With `openCommand`: the card asks to turn something back on, and draws this in place of its sentence. */
  turnOn?: ExecApprovalTurnOn;
} & ExecApprovalCardFacts;

/**
 * What the approval card asks and how long it waits, under a permission mode
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, sections 4, 5 and 8).
 */
export type ExecApprovalCardFacts = {
  /** How long the card stays answerable; the default window without it. */
  timeoutMs?: number;
  /** Every program the command needs that is not allowed yet: "Can Nova use Python and rsync?". */
  programs?: string[];
  /** A recursive forced delete the agent has confirmed: asked about as a delete. */
  recursiveForceDelete?: boolean;
  /** The agent's permission mode, which the card's link draws. */
  permissionMode?: string;
};

type ExecApprovalRequestToolParams = RequestExecApprovalDecisionParams & {
  timeoutMs: number;
  twoPhase: true;
};

function buildExecApprovalRequestToolParams(params: RequestExecApprovalDecisionParams): ExecApprovalRequestToolParams {
  return {
    id: params.id,
    ...(params.command ? { command: params.command } : {}),
    ...(params.commandArgv ? { commandArgv: params.commandArgv } : {}),
    systemRunPlan: params.systemRunPlan,
    env: params.env,
    cwd: params.cwd,
    nodeId: params.nodeId,
    host: params.host,
    security: params.security,
    ask: params.ask,
    agentId: params.agentId,
    resolvedPath: params.resolvedPath,
    ...(params.alwaysAllowPersists === undefined ? {} : { alwaysAllowPersists: params.alwaysAllowPersists }),
    sessionKey: params.sessionKey,
    turnSourceChannel: params.turnSourceChannel,
    turnSourceTo: params.turnSourceTo,
    turnSourceAccountId: params.turnSourceAccountId,
    turnSourceThreadId: params.turnSourceThreadId,
    ...(params.turnSourceOwner === true ? { turnSourceOwner: true } : {}),
    ...(params.askSessionKey ? { askSessionKey: params.askSessionKey } : {}),
    ...(params.programs && params.programs.length > 0 ? { programs: params.programs } : {}),
    ...(params.recursiveForceDelete ? { recursiveForceDelete: true } : {}),
    ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
    ...(params.openCommand === true ? { openCommand: true } : {}),
    ...(params.limitReset ? { limitReset: params.limitReset } : {}),
    ...(params.operatorOnly === true ? { operatorOnly: true } : {}),
    ...(params.turnOn ? { turnOn: params.turnOn } : {}),
    timeoutMs: params.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    twoPhase: true,
  };
}

type ParsedDecision = { present: boolean; value: string | null };

function parseDecision(value: unknown): ParsedDecision {
  if (!value || typeof value !== "object") {
    return { present: false, value: null };
  }
  // Distinguish "field missing" from "field present but null/invalid".
  // Registration responses intentionally omit `decision`; decision waits can include it.
  if (!Object.hasOwn(value, "decision")) {
    return { present: false, value: null };
  }
  const decision = (value as { decision?: unknown }).decision;
  return { present: true, value: typeof decision === "string" ? decision : null };
}

function parseString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseExpiresAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export type ExecApprovalRegistration = {
  id: string;
  expiresAtMs: number;
  finalDecision?: string | null;
};

export async function registerExecApprovalRequest(
  params: RequestExecApprovalDecisionParams,
): Promise<ExecApprovalRegistration> {
  // Two-phase registration is critical: the ID must be registered server-side
  // before exec returns `approval-pending`, otherwise `/approve` can race and orphan.
  const registrationResult = await callGatewayTool<{
    id?: string;
    expiresAtMs?: number;
    decision?: string;
  }>(
    "exec.approval.request",
    { timeoutMs: DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS },
    buildExecApprovalRequestToolParams(params),
    { expectFinal: false },
  );
  const decision = parseDecision(registrationResult);
  const id = parseString(registrationResult?.id) ?? params.id;
  const expiresAtMs =
    parseExpiresAtMs(registrationResult?.expiresAtMs) ?? Date.now() + (params.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
  if (decision.present) {
    return { id, expiresAtMs, finalDecision: decision.value };
  }
  return { id, expiresAtMs };
}

/**
 * How long to wait on the gateway for an answer: the card's own window when it
 * is longer than the default (30 minutes under a permission mode), plus the
 * same margin the default has, so the wait never gives up before the card does.
 */
function decisionWaitTimeoutMs(expiresAtMs: number | undefined): number {
  if (expiresAtMs === undefined) {
    return DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS;
  }
  const margin = DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS - DEFAULT_APPROVAL_TIMEOUT_MS;
  return Math.max(DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS, expiresAtMs - Date.now() + margin);
}

export async function waitForExecApprovalDecision(
  id: string,
  opts: { expiresAtMs?: number } = {},
): Promise<string | null> {
  try {
    const decisionResult = await callGatewayTool<{ decision: string }>(
      "exec.approval.waitDecision",
      { timeoutMs: decisionWaitTimeoutMs(opts.expiresAtMs) },
      { id },
    );
    return parseDecision(decisionResult).value;
  } catch (err) {
    // Timeout/cleanup path: treat missing/expired as no decision so askFallback applies.
    const message = String(err).toLowerCase();
    if (message.includes("approval expired or not found")) {
      return null;
    }
    throw err;
  }
}

export async function resolveRegisteredExecApprovalDecision(params: {
  approvalId: string;
  preResolvedDecision: string | null | undefined;
  /** When the card stops being answerable, which sets how long the wait lasts. */
  expiresAtMs?: number;
}): Promise<string | null> {
  if (params.preResolvedDecision !== undefined) {
    return params.preResolvedDecision ?? null;
  }
  return await waitForExecApprovalDecision(params.approvalId, { expiresAtMs: params.expiresAtMs });
}

export async function requestExecApprovalDecision(params: RequestExecApprovalDecisionParams): Promise<string | null> {
  const registration = await registerExecApprovalRequest(params);
  if (Object.hasOwn(registration, "finalDecision")) {
    return registration.finalDecision ?? null;
  }
  return await waitForExecApprovalDecision(registration.id, { expiresAtMs: registration.expiresAtMs });
}

type HostExecApprovalParams = {
  approvalId: string;
  command?: string;
  commandArgv?: string[];
  systemRunPlan?: SystemRunApprovalPlan;
  env?: Record<string, string>;
  workdir: string;
  host: "gateway" | "node";
  nodeId?: string;
  security: ExecSecurity;
  ask: ExecAsk;
  agentId?: string;
  resolvedPath?: string;
  alwaysAllowPersists?: boolean;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  turnSourceOwner?: boolean;
  askSessionKey?: string;
} & ExecApprovalCardFacts;

type ExecApprovalRequesterContext = {
  agentId?: string;
  sessionKey?: string;
};

export function buildExecApprovalRequesterContext(params: ExecApprovalRequesterContext): {
  agentId?: string;
  sessionKey?: string;
} {
  return {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  };
}

type ExecApprovalTurnSourceContext = {
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  turnSourceOwner?: boolean;
};

export function buildExecApprovalTurnSourceContext(
  params: ExecApprovalTurnSourceContext,
): ExecApprovalTurnSourceContext {
  return {
    turnSourceChannel: params.turnSourceChannel,
    turnSourceTo: params.turnSourceTo,
    turnSourceAccountId: params.turnSourceAccountId,
    turnSourceThreadId: params.turnSourceThreadId,
    ...(params.turnSourceOwner === true ? { turnSourceOwner: true } : {}),
  };
}

function buildHostApprovalDecisionParams(params: HostExecApprovalParams): RequestExecApprovalDecisionParams {
  return {
    id: params.approvalId,
    command: params.command,
    commandArgv: params.commandArgv,
    systemRunPlan: params.systemRunPlan,
    env: params.env,
    cwd: params.workdir,
    nodeId: params.nodeId,
    host: params.host,
    security: params.security,
    ask: params.ask,
    ...buildExecApprovalRequesterContext({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    }),
    resolvedPath: params.resolvedPath,
    alwaysAllowPersists: params.alwaysAllowPersists,
    ...buildExecApprovalTurnSourceContext(params),
    ...(params.askSessionKey ? { askSessionKey: params.askSessionKey } : {}),
    timeoutMs: params.timeoutMs,
    programs: params.programs,
    recursiveForceDelete: params.recursiveForceDelete,
    permissionMode: params.permissionMode,
  };
}

export async function requestExecApprovalDecisionForHost(params: HostExecApprovalParams): Promise<string | null> {
  return await requestExecApprovalDecision(buildHostApprovalDecisionParams(params));
}

export async function registerExecApprovalRequestForHost(
  params: HostExecApprovalParams,
): Promise<ExecApprovalRegistration> {
  return await registerExecApprovalRequest(buildHostApprovalDecisionParams(params));
}

export async function registerExecApprovalRequestForHostOrThrow(
  params: HostExecApprovalParams,
): Promise<ExecApprovalRegistration> {
  try {
    return await registerExecApprovalRequestForHost(params);
  } catch (err) {
    throw new Error(`Exec approval registration failed: ${String(err)}`, { cause: err });
  }
}
