import { randomUUID } from "node:crypto";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isOperatorBuildlessFlowRun, readFlowRunMakerOrigin, readFlowRunParentId } from "../builds/maker-origin.js";
import type { FlowRun } from "../lib/types.js";

export interface FlowRuntimeGrantLimits {
  maxAgentCalls?: number;
  maxRuntimeMinutes?: number;
  maxPromptChars?: number;
  maxResultBytes?: number;
}

export interface FlowRuntimeGrant {
  id: string;
  runId: string;
  flowName: string;
  expiresAt: number;
  allowedMethods: Set<string>;
  agents: Set<string>;
  /**
   * Agents explicitly declared as `agent:<id>` under `## Requires` (`runtimeAgents`).
   * When `enforceAskAgentGrant` is true, `flow.runtime.askAgent` may ask only these
   * declared agents — there is no default `"main"` and no implicit run agent.
   */
  askAgentDeclaredAgents: Set<string>;
  /**
   * Agents a restricted run (`enforceAskAgentGrant === true`) may reach via
   * `flow.runtime.callAgent`: declared `runtimeAgents` plus `"passthrough"` only,
   * with no default `"main"` and no implicit run agent.
   */
  callAgentRestrictedAgents: Set<string>;
  /**
   * Whether `flow.runtime.askAgent` and `flow.runtime.callAgent` are held to the
   * declared-agent restriction (false for runs whose recorded build maker and
   * ancestor chain are all the operator, regardless of trigger; true for
   * outside-made, unknown-maker, non-owner-started, or restricted-parent child runs).
   */
  enforceAskAgentGrant: boolean;
  limits: Required<FlowRuntimeGrantLimits>;
  usage: {
    /** Every agent call the run made on this grant, `callAgent` and `askAgent` alike. */
    agentCalls: number;
    /** The part of `agentCalls` that were asks on an operator-made run, which never use up `callAgent`'s allowance. */
    openAskCalls: number;
  };
  /** Limits an operator-made run has already been warned about, so each is said once per grant. */
  warnedLimits: Set<FlowRuntimeAgentLimit>;
}

type FlowRuntimeAgentLimit = "maxAgentCalls" | "maxPromptChars";

export interface CreateFlowRuntimeGrantOptions {
  allowedMethods?: string[];
  /** Replaces the default agents (the run's own and passthrough). */
  agents?: string[];
  /**
   * The agents the build's sealed FLOW.md declares as `agent:<id>` under
   * `## Requires` (`artifact.runtimeAgents`, #919). Added to the agents above,
   * never replacing them.
   */
  runtimeAgents?: readonly string[];
  /** Explicit override for whether `flow.runtime.askAgent` enforces the grant. */
  enforceAskAgentGrant?: boolean;
  expiresInMs?: number;
  limits?: FlowRuntimeGrantLimits;
}

/**
 * A call this grant refused, for the run it belongs to (#919). The bridge
 * records it on the run, so a failure the refusal caused can name the refusal
 * rather than the exit code it ended in.
 */
export interface FlowRuntimeGrantRefusal {
  runId: string;
  method: string;
  agentId: string;
}

/** A call this grant let through past one of its limits. The bridge notes it on the run. */
export interface FlowRuntimeGrantWarning {
  runId: string;
  method: string;
  message: string;
}

export type FlowRuntimeGrantCheck =
  | { ok: true; grant: FlowRuntimeGrant; warning?: FlowRuntimeGrantWarning }
  | { ok: false; status: number; message: string; refusal?: FlowRuntimeGrantRefusal };

const DEFAULT_ALLOWED_METHODS = [
  "flow.runtime.log",
  "flow.runtime.updateStatus",
  "flow.runtime.setProgress",
  "flow.runtime.emitEvent",
  "flow.runtime.saveResult",
  "flow.runtime.heartbeat",
  "flow.runtime.callAgent",
  "flow.runtime.injectIntoSession",
  "flow.runtime.skills.resolve",
  "flow.runtime.doctor",
  "flow.runtime.tools.list",
  "flow.runtime.tools.describe",
  "flow.runtime.tools.probe",
  "flow.runtime.tools.call",
  // Flow Runtime v4 — every artifact may use the full v4 surface
  // unless a caller overrides allowedMethods explicitly. Locking
  // these down per-call would force every caller to pass an
  // allowedMethods array; keeping them on by default matches the
  // v3 behaviour for callAgent/log/etc.
  "flow.runtime.state.get",
  "flow.runtime.state.set",
  "flow.runtime.state.delete",
  "flow.runtime.askAgent",
  "flow.runtime.askHuman",
  "flow.runtime.askFlow",
  "flow.runtime.notifyHuman",
  "flow.runtime.asks.list",
  "flow.runtime.awaitRegister",
  "flow.runtime.touch",
  "flow.runtime.extend",
  "flow.runtime.contacts.find",
  "flow.runtime.contacts.get",
  "flow.runtime.contacts.primary",
  "flow.runtime.contacts.findByAddress",
  "flow.runtime.credentials.request",
  "flow.runtime.credentials.use",
  "flow.runtime.credentials.release",
];

const DEFAULT_LIMITS: Required<FlowRuntimeGrantLimits> = {
  maxAgentCalls: 100,
  maxRuntimeMinutes: 60,
  // Bumped from 40k -> 200k on 2026-05-18 to give the new "auto-prepend
  // resolved skill bodies" path room. Skill bodies routinely add 1-6 KB
  // each, and a flow can reference several; 40k was being hit. Per-call
  // hard ceiling stays via the underlying agent's own context budget.
  maxPromptChars: 200_000,
  maxResultBytes: 1_000_000,
};

const DEFAULT_RAW_LLM_AGENT_ID = "passthrough";

/**
 * The live grants, held on a global slot rather than at module scope.
 *
 * A grant is minted where the artifact is started and validated where its
 * HTTP callback lands. Through the seam this module is evaluated twice, and
 * the two halves are on opposite sides of that line today: the artifact runner
 * and the provider supervisor mint, the local bridge validates. Two maps means
 * every callback the artifact makes is answered 401 "grant is missing or
 * expired" against a grant that was minted seconds earlier and is perfectly
 * valid -- the artifact fails with an auth error nobody can reproduce by
 * looking at the grant.
 */
const RUNTIME_GRANTS_KEY = Symbol.for("player-one.flowdown.runtime.grants");

function grantMap(): Map<string, FlowRuntimeGrant> {
  return resolveGlobalSingleton(RUNTIME_GRANTS_KEY, () => new Map<string, FlowRuntimeGrant>());
}

const MAX_PARENT_RUN_CHAIN_DEPTH = 16;

/**
 * Whether `flow.runtime.askAgent` must be held to declared `runtimeAgents` and
 * grant limits on this run:
 * - A flow whose recorded build maker (`flow_builds.makerOrigin`, capped by
 *   `flow_runs.starterOrigin`) is `"operator"` stays unrestricted whatever
 *   triggered it (webhook, channel, poller, cron, API), unless an ancestor run
 *   in its `parentRunId` chain is restricted.
 * - An outside-made flow, an unknown-maker flow (missing `makerOrigin`, missing
 *   build, or unreadable store — fail closed), a non-owner-started run
 *   (`starterOrigin !== "operator"`), or a child run descended from any
 *   restricted parent returns true.
 */
export function isRestrictedAskAgentFlowRun(run: FlowRun): boolean {
  const visited = new Set<string>();
  let currentId: string | undefined = typeof run.id === "string" && run.id.trim() ? run.id.trim() : undefined;
  let nextParentHint: string | undefined =
    typeof run.parentRunId === "string" && run.parentRunId.trim() ? run.parentRunId.trim() : undefined;

  for (let depth = 0; depth <= MAX_PARENT_RUN_CHAIN_DEPTH; depth += 1) {
    if (!currentId || visited.has(currentId)) {
      return true;
    }
    visited.add(currentId);

    const makerOrigin = readFlowRunMakerOrigin(currentId);
    if (makerOrigin !== "operator" && !isOperatorBuildlessFlowRun(currentId)) {
      return true;
    }

    const parentId = depth === 0 ? (nextParentHint ?? readFlowRunParentId(currentId)) : readFlowRunParentId(currentId);
    nextParentHint = undefined;
    if (!parentId) {
      return false;
    }
    currentId = parentId;
  }

  // Chain exceeded MAX_PARENT_RUN_CHAIN_DEPTH: fail closed.
  return true;
}

export function createFlowRuntimeGrant(run: FlowRun, options: CreateFlowRuntimeGrantOptions = {}): FlowRuntimeGrant {
  cleanupExpiredFlowRuntimeGrants();
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const defaultAgents = [run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID];
  const baseAgents = options.agents?.length ? options.agents : defaultAgents;
  const declaredAgents = (options.runtimeAgents ?? []).map((id) => id.trim()).filter((id) => id.length > 0);
  const grant: FlowRuntimeGrant = {
    id: `grant_${randomUUID().replace(/-/g, "")}`,
    runId: run.id,
    flowName: run.flowName,
    expiresAt: Date.now() + (options.expiresInMs ?? limits.maxRuntimeMinutes * 60_000),
    allowedMethods: new Set(options.allowedMethods ?? DEFAULT_ALLOWED_METHODS),
    agents: new Set([...baseAgents, ...declaredAgents]),
    askAgentDeclaredAgents: new Set(declaredAgents),
    callAgentRestrictedAgents: new Set([DEFAULT_RAW_LLM_AGENT_ID, ...declaredAgents]),
    enforceAskAgentGrant: options.enforceAskAgentGrant ?? isRestrictedAskAgentFlowRun(run),
    limits,
    usage: {
      agentCalls: 0,
      openAskCalls: 0,
    },
    warnedLimits: new Set(),
  };
  grantMap().set(grant.id, grant);
  return grant;
}

export function revokeFlowRuntimeGrant(grantId: string): void {
  grantMap().delete(grantId);
}

export function validateFlowRuntimeGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}): FlowRuntimeGrantCheck {
  cleanupExpiredFlowRuntimeGrants();
  const grant = grantMap().get(params.grantId);
  if (!grant) {
    return { ok: false, status: 401, message: "runtime grant is missing or expired" };
  }
  if (Date.now() > grant.expiresAt) {
    grantMap().delete(grant.id);
    return { ok: false, status: 401, message: "runtime grant expired" };
  }
  if (!grant.allowedMethods.has(params.method)) {
    return { ok: false, status: 403, message: `runtime grant does not allow ${params.method}` };
  }
  const runId = typeof params.payload.runId === "string" ? params.payload.runId : "";
  if (runId !== grant.runId) {
    return { ok: false, status: 403, message: "runtime grant does not match run" };
  }

  const enforceAgentGrant =
    params.method === "flow.runtime.callAgent" ||
    (params.method === "flow.runtime.askAgent" && grant.enforceAskAgentGrant);
  if (enforceAgentGrant) {
    const isAskAgent = params.method === "flow.runtime.askAgent";
    const agentId = isAskAgent
      ? typeof params.payload.agent === "string" && params.payload.agent.trim()
        ? params.payload.agent.trim()
        : typeof params.payload.agentId === "string" && params.payload.agentId.trim()
          ? params.payload.agentId.trim()
          : null
      : typeof params.payload.agentId === "string" && params.payload.agentId.trim()
        ? params.payload.agentId.trim()
        : null;
    const allowedAgents = isAskAgent
      ? grant.askAgentDeclaredAgents
      : grant.enforceAskAgentGrant
        ? grant.callAgentRestrictedAgents
        : grant.agents;
    if (agentId && !allowedAgents.has(agentId)) {
      return {
        ok: false,
        status: 403,
        message: isAskAgent
          ? refusedAskAgentMessage(agentId)
          : grant.enforceAskAgentGrant
            ? refusedRestrictedCallAgentMessage(agentId)
            : refusedAgentMessage(agentId),
        refusal: { runId: grant.runId, method: params.method, agentId },
      };
    }
  }
  if (params.method === "flow.runtime.callAgent" || params.method === "flow.runtime.askAgent") {
    return meterAgentCall(grant, params.method, params.payload);
  }

  if (params.method === "flow.runtime.saveResult") {
    const size = Buffer.byteLength(JSON.stringify(params.payload.result ?? null), "utf8");
    if (size > grant.limits.maxResultBytes) {
      return { ok: false, status: 413, message: "runtime grant result size limit exceeded" };
    }
  }

  return { ok: true, grant };
}

/**
 * Counts an agent call and holds it to the grant's limits. An ask on an
 * operator-made run is counted and warned about, never refused: the owner's own
 * flow keeps going. Every other agent call is refused at the limit.
 */
function meterAgentCall(
  grant: FlowRuntimeGrant,
  method: string,
  payload: Record<string, unknown>,
): FlowRuntimeGrantCheck {
  const promptChars = typeof payload.prompt === "string" ? payload.prompt.length : 0;
  if (method === "flow.runtime.askAgent" && !grant.enforceAskAgentGrant) {
    const message = openAskWarning(grant, promptChars);
    grant.usage.agentCalls += 1;
    grant.usage.openAskCalls += 1;
    return { ok: true, grant, ...(message ? { warning: { runId: grant.runId, method, message } } : {}) };
  }
  if (grant.usage.agentCalls - grant.usage.openAskCalls >= grant.limits.maxAgentCalls) {
    return { ok: false, status: 429, message: "runtime grant agent call limit reached" };
  }
  if (promptChars > grant.limits.maxPromptChars) {
    return { ok: false, status: 413, message: "runtime grant prompt size limit exceeded" };
  }
  grant.usage.agentCalls += 1;
  return { ok: true, grant };
}

/** The limits this ask passes that the run has not been warned about yet, in one message. */
function openAskWarning(grant: FlowRuntimeGrant, promptChars: number): string | null {
  const { maxAgentCalls, maxPromptChars } = grant.limits;
  const passed: Array<[FlowRuntimeAgentLimit, string]> = [];
  if (grant.usage.agentCalls >= maxAgentCalls) {
    passed.push(["maxAgentCalls", `more than ${maxAgentCalls} agent calls since it last started or resumed`]);
  }
  if (promptChars > maxPromptChars) {
    passed.push(["maxPromptChars", `an ask of ${promptChars} characters, over the usual ${maxPromptChars}`]);
  }
  const fresh = passed.filter(([limit]) => !grant.warnedLimits.has(limit));
  if (fresh.length === 0) {
    return null;
  }
  for (const [limit] of fresh) {
    grant.warnedLimits.add(limit);
  }
  return `This run has made ${fresh.map(([, text]) => text).join(" and ")}. It continues, because the operator made this flow.`;
}

/**
 * Says what the flow can do about it (#919). The grant lists the run's own
 * agent, passthrough and the agents the build's FLOW.md declares, so the fix
 * is in the source, or in not naming an agent at all.
 */
function refusedAgentMessage(agentId: string): string {
  return (
    `runtime grant does not allow agent ${agentId}. A compiled flow may call passthrough, the agent its run ` +
    `belongs to, and each agent its FLOW.md names as \`agent:<id>\` under ## Requires. Name it as ` +
    `\`agent:${agentId}\` in FLOW.md and rebuild, or omit agentId for a plain model call.`
  );
}

function refusedRestrictedCallAgentMessage(agentId: string): string {
  return (
    `runtime grant does not allow agent ${agentId}. A flow not made by the operator may call only passthrough ` +
    `and agents its FLOW.md names as \`agent:<id>\` under ## Requires. Name it as \`agent:${agentId}\` in ` +
    `FLOW.md and rebuild, or omit agentId for a plain model call.`
  );
}

function refusedAskAgentMessage(agentId: string): string {
  return (
    `runtime grant does not allow agent ${agentId}. A flow not made by the operator may ask only agents its ` +
    `FLOW.md names as \`agent:<id>\` under ## Requires. Name it as \`agent:${agentId}\` in FLOW.md and rebuild, ` +
    `or omit agent for a plain model call.`
  );
}

function cleanupExpiredFlowRuntimeGrants(): void {
  const now = Date.now();
  for (const [id, grant] of grantMap()) {
    if (grant.expiresAt <= now) {
      grantMap().delete(id);
    }
  }
}
