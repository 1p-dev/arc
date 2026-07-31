import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";

type SubagentRunRequest = {
  sessionKey: string;
  message: string;
  deliver?: boolean;
  idempotencyKey?: string;
  agentId?: string;
};

type SubagentBackend = {
  kind: "plugin-runtime" | "loopback-gateway";
  run: (request: SubagentRunRequest) => Promise<{ runId: string }>;
  waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<{
    status: "ok" | "error" | "timeout";
    error?: string;
    waitExpired?: boolean;
  }>;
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
      }) => Promise<{ runId: string }>;
      waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<{
        status: "ok" | "error" | "timeout";
        error?: string;
        waitExpired?: boolean;
      }>;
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
  return /subagent methods are only available during a gateway request|requires a gateway request scope|No scope set/i.test(message);
}

export async function createLoopbackGatewaySubagentBackend(params: {
  requestTimeoutMs?: number;
} = {}): Promise<SubagentBackend> {
  const port = process.env.OPENCLAW_GATEWAY_PORT?.trim() || "18789";
  const url = process.env.FLOWDOWN_AGENT_GATEWAY_WS_URL?.trim() || `ws://127.0.0.1:${port}`;
  const token = process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim() || process.env.OPENCLAW_GATEWAY_TOKEN?.trim();
  const client = await connectGatewayClient({
    url,
    token,
    requestTimeoutMs: params.requestTimeoutMs ?? 30_000,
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
      });
      if (typeof payload?.runId !== "string" || !payload.runId) {
        throw new Error("Gateway agent method returned an invalid runId.");
      }
      return { runId: payload.runId };
    },
    async waitForRun(waitParams) {
      const timeoutMs = waitParams.timeoutMs == null ? null : waitParams.timeoutMs + 5_000;
      const payload = await client.request<{
        status?: string;
        error?: string;
        waitExpired?: boolean;
      }>("agent.wait", {
        runId: waitParams.runId,
        ...(waitParams.timeoutMs != null ? { timeoutMs: waitParams.timeoutMs } : {}),
      }, { timeoutMs });
      if (payload?.status !== "ok" && payload?.status !== "error" && payload?.status !== "timeout") {
        throw new Error(`Gateway agent.wait returned unexpected status: ${payload?.status}`);
      }
      return {
        status: payload.status,
        ...(typeof payload.error === "string" && payload.error ? { error: payload.error } : {}),
        ...(typeof payload.waitExpired === "boolean" ? { waitExpired: payload.waitExpired } : {}),
      };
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

/**
 * Open a one-shot loopback gateway client authenticated as an admin operator.
 * Exposed for the temporary session-recovery tools in `tools/session-recovery.ts`
 * (agency-agent/agency-agent#74). Drop the `export` back to default visibility
 * when those tools are removed.
 */
export async function connectGatewayClient(params: {
  url: string;
  token?: string;
  requestTimeoutMs: number;
}): Promise<LoopbackGatewayClient> {
  const client = new LoopbackGatewayClient(params);
  await client.connect();
  return client;
}

export class LoopbackGatewayClient {
  private client: GatewayClient | null = null;
  private connected = false;

  constructor(private readonly options: {
    url: string;
    token?: string;
    requestTimeoutMs: number;
  }) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) {
          this.client?.stop();
          reject(err);
          return;
        }
        this.connected = true;
        resolve();
      };
      timer = setTimeout(() => {
        finish(new Error("loopback gateway client connect timed out"));
      }, this.options.requestTimeoutMs);

      // GatewayClient owns the canonical <state>/identity/device.json identity,
      // current signature protocol, and device-token persistence. Keeping those
      // responsibilities here previously created a second "node" system device.
      this.client = new GatewayClient({
        url: this.options.url,
        token: this.options.token, // secret-scan-ok
        requestTimeoutMs: this.options.requestTimeoutMs,
        clientName: "gateway-client",
        clientDisplayName: "Easy Internal Network",
        clientVersion: "0.1.0",
        mode: "backend",
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals"],
        caps: ["tool-events"],
        onHelloOk: () => finish(),
        onConnectError: (err) => finish(err),
        onClose: (code, reason) => {
          this.connected = false;
          if (!settled) {
            finish(new Error(`loopback gateway closed: ${code} ${reason}`.trim()));
          }
        },
      });
      this.client.start();
    });
  }

  request<T>(method: string, params: Record<string, unknown> = {}, opts: { timeoutMs?: number | null } = {}): Promise<T> {
    if (!this.connected || !this.client) throw new Error("loopback gateway is not connected");
    return this.client.request<T>(method, params, opts);
  }

  close(): void {
    this.client?.stop();
    this.client = null;
    this.connected = false;
  }
}
