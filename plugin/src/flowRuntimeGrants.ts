import { randomUUID } from "node:crypto";
import type { FlowRun } from "../../easyclaw/src/flowdown/lib/types.js";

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
  limits: Required<FlowRuntimeGrantLimits>;
  usage: {
    agentCalls: number;
  };
}

export interface CreateFlowRuntimeGrantOptions {
  allowedMethods?: string[];
  agents?: string[];
  expiresInMs?: number;
  limits?: FlowRuntimeGrantLimits;
}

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

const grants = new Map<string, FlowRuntimeGrant>();

export function createFlowRuntimeGrant(
  run: FlowRun,
  options: CreateFlowRuntimeGrantOptions = {},
): FlowRuntimeGrant {
  cleanupExpiredFlowRuntimeGrants();
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  const defaultAgents = Array.from(new Set([run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID]));
  const grant: FlowRuntimeGrant = {
    id: `grant_${randomUUID().replace(/-/g, "")}`,
    runId: run.id,
    flowName: run.flowName,
    expiresAt: Date.now() + (options.expiresInMs ?? limits.maxRuntimeMinutes * 60_000),
    allowedMethods: new Set(options.allowedMethods ?? DEFAULT_ALLOWED_METHODS),
    agents: new Set(options.agents?.length ? options.agents : defaultAgents),
    limits,
    usage: {
      agentCalls: 0,
    },
  };
  grants.set(grant.id, grant);
  return grant;
}

export function revokeFlowRuntimeGrant(grantId: string): void {
  grants.delete(grantId);
}

export function validateFlowRuntimeGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}): { ok: true; grant: FlowRuntimeGrant } | { ok: false; status: number; message: string } {
  cleanupExpiredFlowRuntimeGrants();
  const grant = grants.get(params.grantId);
  if (!grant) {
    return { ok: false, status: 401, message: "runtime grant is missing or expired" };
  }
  if (Date.now() > grant.expiresAt) {
    grants.delete(grant.id);
    return { ok: false, status: 401, message: "runtime grant expired" };
  }
  if (!grant.allowedMethods.has(params.method)) {
    return { ok: false, status: 403, message: `runtime grant does not allow ${params.method}` };
  }
  const runId = typeof params.payload.runId === "string" ? params.payload.runId : "";
  if (runId !== grant.runId) {
    return { ok: false, status: 403, message: "runtime grant does not match run" };
  }

  if (params.method === "flow.runtime.callAgent") {
    const agentId =
      typeof params.payload.agentId === "string" && params.payload.agentId.trim()
        ? params.payload.agentId.trim()
        : null;
    if (agentId && !grant.agents.has(agentId)) {
      return { ok: false, status: 403, message: `runtime grant does not allow agent ${agentId}` };
    }
    if (grant.usage.agentCalls >= grant.limits.maxAgentCalls) {
      return { ok: false, status: 429, message: "runtime grant agent call limit reached" };
    }
    const prompt = typeof params.payload.prompt === "string" ? params.payload.prompt : "";
    if (prompt.length > grant.limits.maxPromptChars) {
      return { ok: false, status: 413, message: "runtime grant prompt size limit exceeded" };
    }
    grant.usage.agentCalls += 1;
  }

  if (params.method === "flow.runtime.saveResult") {
    const size = Buffer.byteLength(JSON.stringify(params.payload.result ?? null), "utf8");
    if (size > grant.limits.maxResultBytes) {
      return { ok: false, status: 413, message: "runtime grant result size limit exceeded" };
    }
  }

  return { ok: true, grant };
}

function cleanupExpiredFlowRuntimeGrants(): void {
  const now = Date.now();
  for (const [id, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(id);
  }
}
