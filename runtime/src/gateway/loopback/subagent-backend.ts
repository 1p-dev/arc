// The two backends behind the flow-runtime and host-site fallback: the
// in-process runtime one, and the loopback-gateway one used when the caller has
// no runtime request scope. The client itself lives in ./client.ts.
import type { SubagentWaitResult } from "../../plugins/runtime/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { toSubagentWaitResult } from "../agent-wait-result.js";
import { connectGatewayClient } from "./client.js";

type SubagentRunRequest = {
  sessionKey: string;
  message: string;
  deliver?: boolean;
  idempotencyKey?: string;
  agentId?: string;
  /** Whose message it is (a flow's, `flowRunInputProvenance`); its origin rides the in-process runtime only. */
  inputProvenance?: InputProvenance;
};

export type SubagentBackend = {
  kind: "plugin-runtime" | "loopback-gateway";
  run: (request: SubagentRunRequest) => Promise<{ runId: string }>;
  waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<SubagentWaitResult>;
  getSessionMessages: (params: { sessionKey: string; limit?: number }) => Promise<{ messages: unknown[] }>;
  close: () => Promise<void>;
};

type PluginApiLike = {
  runtime: {
    subagent: {
      run: (request: {
        sessionKey: string;
        message: string;
        provider?: string;
        model?: string;
        extraSystemPrompt?: string;
        lane?: string;
        deliver?: boolean;
        idempotencyKey?: string;
        agentId?: string;
        inputProvenance?: InputProvenance;
      }) => Promise<{ runId: string }>;
      waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<SubagentWaitResult>;
      getSessionMessages: (params: { sessionKey: string; limit?: number }) => Promise<{ messages: unknown[] }>;
    };
  };
};

export function createPluginSubagentBackend(api: PluginApiLike): SubagentBackend {
  return {
    kind: "plugin-runtime",
    run: (request) => api.runtime.subagent.run(request),
    waitForRun: (params) => api.runtime.subagent.waitForRun(params),
    getSessionMessages: (params) => api.runtime.subagent.getSessionMessages(params),
    close: async () => undefined,
  };
}

export function shouldFallbackToLoopbackSubagent(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /subagent methods are only available during a gateway request|requires a gateway request scope|No scope set/i.test(
    message,
  );
}

export async function createLoopbackGatewaySubagentBackend(
  params: {
    requestTimeoutMs?: number;
  } = {},
): Promise<SubagentBackend> {
  const port = process.env.PLAYER_ONE_GATEWAY_PORT?.trim() || "18789";
  const url = process.env.FLOWDOWN_AGENT_GATEWAY_WS_URL?.trim() || `ws://127.0.0.1:${port}`;
  const token = process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim() || process.env.PLAYER_ONE_GATEWAY_TOKEN?.trim();
  const client = await connectGatewayClient({
    url,
    token,
    requestTimeoutMs: params.requestTimeoutMs ?? 30_000,
    // Least privilege: `agent`, `agent.wait`, and `sessions.get` need read/write only, never `operator.admin`.
    scopes: ["operator.read", "operator.write"],
  });

  return {
    kind: "loopback-gateway",
    async run(request) {
      const payload = await client.request<{ runId?: string }>("agent", {
        sessionKey: request.sessionKey,
        message: request.message,
        deliver: request.deliver ?? true,
        ...(request.agentId ? { agentId: request.agentId } : {}),
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
        // A loopback connection may not state an origin (the `agent` method refuses one), so the message goes without
        // it, which is outside: the fallback never carries more than the in-process runtime would.
        ...(request.inputProvenance ? { inputProvenance: withoutOrigin(request.inputProvenance) } : {}),
      });
      if (typeof payload?.runId !== "string" || !payload.runId) {
        throw new Error("Gateway agent method returned an invalid runId.");
      }
      return { runId: payload.runId };
    },
    async waitForRun(waitParams) {
      const timeoutMs = waitParams.timeoutMs == null ? null : waitParams.timeoutMs + 5_000;
      const payload = await client.request<unknown>(
        "agent.wait",
        {
          runId: waitParams.runId,
          ...(waitParams.timeoutMs != null ? { timeoutMs: waitParams.timeoutMs } : {}),
        },
        { timeoutMs },
      );
      return toSubagentWaitResult(payload);
    },
    async getSessionMessages(sessionParams) {
      const payload = await client.request<{ messages?: unknown[] }>("sessions.get", {
        key: sessionParams.sessionKey,
        ...(sessionParams.limit != null ? { limit: sessionParams.limit } : {}),
      });
      return { messages: Array.isArray(payload?.messages) ? payload.messages : [] };
    },
    close: async () => {
      client.close();
    },
  };
}

function withoutOrigin(provenance: InputProvenance): InputProvenance {
  const { origin: _stated, ...rest } = provenance;
  return rest;
}
