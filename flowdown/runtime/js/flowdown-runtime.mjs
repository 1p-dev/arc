const DEFAULT_TIMEOUT_MS = 30_000;

export class FlowdownRuntime {
  constructor(options = {}) {
    this.runId = requiredString(options.runId ?? env("EASY_RUN_ID"), "runId");
    this.runToken = optionalString(options.runToken ?? env("EASY_RUN_TOKEN"));
    this.workspaceId = optionalString(options.workspaceId ?? env("EASY_WORKSPACE_ID"));
    this.flowName = optionalString(options.flowName ?? env("EASY_FLOW_NAME") ?? env("EASY_FLOW_ID"));
    this.agentId = optionalString(options.agentId ?? env("EASY_AGENT_ID"));
    this.input = options.input ?? parseJsonEnv("EASY_FLOW_INPUT_JSON", {});
    this.transport = options.transport ?? createDefaultTransport(options);
  }

  static fromEnv(options = {}) {
    return new FlowdownRuntime(options);
  }

  async call(method, params = {}) {
    const response = await this.transport.request(method, this.withRun(params));
    return unwrapGatewayResponse(response, method);
  }

  async log(levelOrMessage, messageOrData, data) {
    let level = "info";
    let message = levelOrMessage;
    let logData = messageOrData;

    if (typeof messageOrData === "string") {
      level = levelOrMessage;
      message = messageOrData;
      logData = data;
    }

    return this.call("flow.runtime.log", {
      level,
      message: requiredString(message, "message"),
      data: logData ?? null,
    });
  }

  debug(message, data) { return this.log("debug", message, data); }
  info(message, data) { return this.log("info", message, data); }
  warn(message, data) { return this.log("warn", message, data); }
  error(message, data) { return this.log("error", message, data); }

  async updateStatus(statusText, data) {
    return this.call("flow.runtime.updateStatus", {
      statusText: requiredString(statusText, "statusText"),
      data: data ?? null,
    });
  }

  status(statusText, data) {
    return this.updateStatus(statusText, data);
  }

  async setProgress(completed, totalOrOptions, label) {
    const options = isPlainObject(totalOrOptions)
      ? totalOrOptions
      : { total: totalOrOptions, label };
    return this.call("flow.runtime.setProgress", {
      completed,
      total: options.total ?? null,
      label: options.label ?? null,
    });
  }

  progress(completed, totalOrOptions, label) {
    return this.setProgress(completed, totalOrOptions, label);
  }

  async emitEvent(type, payload) {
    return this.call("flow.runtime.emitEvent", {
      type: requiredString(type, "type"),
      payload: payload ?? null,
    });
  }

  event(type, payload) {
    return this.emitEvent(type, payload);
  }

  async saveResult(result) {
    return this.call("flow.runtime.saveResult", { result: result ?? null });
  }

  result(result) {
    return this.saveResult(result);
  }

  async heartbeat() {
    return this.call("flow.runtime.heartbeat", {});
  }

  async shouldStop() {
    const heartbeat = await this.heartbeat();
    return Boolean(heartbeat.stopRequested);
  }

  async throwIfStopRequested() {
    const heartbeat = await this.heartbeat();
    if (heartbeat.stopRequested) {
      throw new FlowStopRequestedError(heartbeat.reason ?? "stop_requested", heartbeat);
    }
    return heartbeat;
  }

  async callAgent(options) {
    if (!isPlainObject(options)) throw new Error("callAgent options are required");
    const prompt = requiredString(options.prompt, "prompt");
    const responseFormat = normaliseResponseFormat(options);
    const agentId = optionalString(options.agentId);
    return this.call("flow.runtime.callAgent", {
      ...(agentId ? { agentId } : {}),
      prompt,
      timeoutMs: options.timeoutMs ?? undefined,
      responseFormat,
      maxValidationAttempts: options.maxValidationAttempts ?? undefined,
      metadata: options.metadata ?? null,
    });
  }

  async callAgentText(prompt, options = {}) {
    return this.callAgent({
      ...options,
      prompt,
      responseFormat: "text",
    });
  }

  async callAgentJson(options) {
    if (!isPlainObject(options)) throw new Error("callAgentJson options are required");
    if (!options.schema) throw new Error("schema is required");
    return this.callAgent({
      ...options,
      responseFormat: {
        type: "json_schema",
        name: options.schemaName,
        schema: options.schema,
      },
    });
  }

  async listTools() {
    return this.call("flow.runtime.tools.list", {});
  }

  async describeTool(name) {
    return this.call("flow.runtime.tools.describe", {
      name: requiredString(name, "name"),
    });
  }

  async probeTool(name, options = {}) {
    return this.call("flow.runtime.tools.probe", {
      name: requiredString(name, "name"),
      live: options.live === true,
      input: options.input ?? {},
    });
  }

  async callTool(name, input = {}) {
    return this.call("flow.runtime.tools.call", {
      name: requiredString(name, "name"),
      input,
    });
  }

  withRun(params) {
    return {
      ...params,
      runId: this.runId,
      ...(this.runToken ? { runToken: this.runToken } : {}),
    };
  }
}

export class FlowStopRequestedError extends Error {
  constructor(reason, heartbeat) {
    super(`Flow stop requested: ${reason}`);
    this.name = "FlowStopRequestedError";
    this.reason = reason;
    this.heartbeat = heartbeat;
  }
}

export class HttpJsonGatewayTransport {
  constructor(options = {}) {
    this.url = requiredString(options.url ?? env("EASY_GATEWAY_URL"), "gateway URL");
    this.token = optionalString(options.token ?? env("EASY_GATEWAY_TOKEN"));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch is not available; provide fetchImpl or a custom transport");
    }
  }

  async request(method, params = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(`Gateway HTTP ${response.status}: ${JSON.stringify(body)}`);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class CliGatewayTransport {
  constructor(options = {}) {
    this.cliPath = options.cliPath ?? env("FLOWDOWN_CLI_PATH") ?? null;
    this.command = options.command ?? env("FLOWDOWN_CLI") ?? (this.cliPath ? process.execPath : "flowdown");
    this.commandArgsPrefix = options.commandArgsPrefix ?? (this.cliPath ? [this.cliPath] : []);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? null;
  }

  async request(method, params = {}) {
    const { spawn } = await import("node:child_process");
    const spawnImpl = this.spawnImpl ?? spawn;
    const child = spawnImpl(this.command, [...this.commandArgsPrefix, "rpc", method, "--json-stdin"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`flowdown CLI timed out: ${method}`));
      }, this.timeoutMs);

      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 && code !== 4 && code !== 5 && code !== 6) {
          reject(new Error(stderr.trim() || `flowdown CLI exited with ${code}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout || "null"));
        } catch (err) {
          reject(new Error(`flowdown CLI returned invalid JSON: ${err.message}`));
        }
      });
      child.stdin.end(JSON.stringify(params));
    });
  }
}

export class WebSocketGatewayTransport {
  constructor(options = {}) {
    this.url = requiredString(options.url ?? env("EASY_GATEWAY_URL"), "gateway URL");
    this.token = optionalString(options.token ?? env("EASY_GATEWAY_TOKEN") ?? env("EASY_RUN_TOKEN"));
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.client = options.client ?? {
      id: "flowdown-runtime",
      version: "0.1.0",
      platform: "node",
      mode: "backend",
    };
    this.role = options.role ?? "flow-runtime";
    this.scopes = options.scopes ?? ["flow.runtime"];
    this.pending = new Map();
    this.ws = null;
    this.connected = false;
    this.connectPromise = null;
    if (typeof this.WebSocketImpl !== "function") {
      throw new Error("WebSocket is not available; provide WebSocketImpl or a custom transport");
    }
  }

  async connect() {
    if (this.connected) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.url);
      this.ws = ws;
      const timeout = setTimeout(() => {
        reject(new Error("Gateway WebSocket connect timed out"));
        try { ws.close(); } catch { /* ignore */ }
      }, this.timeoutMs);

      ws.onopen = () => {
        // The gateway should send connect.challenge next. Some adapters may
        // accept connect immediately, so we wait for either challenge or close.
      };

      ws.onmessage = (event) => {
        let frame;
        try {
          frame = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (frame.type === "event" && frame.event === "connect.challenge") {
          const nonce = frame.payload?.nonce;
          this.send({
            type: "req",
            id: randomId(),
            method: "connect",
            params: {
              minProtocol: 3,
              maxProtocol: 3,
              client: this.client,
              role: this.role,
              scopes: this.scopes,
              caps: [],
              auth: this.token ? { token: this.token } : {},
              runtime: {
                runToken: env("EASY_RUN_TOKEN") ?? undefined,
                nonce,
              },
            },
          });
          return;
        }

        if (frame.type === "res" && !this.connected) {
          clearTimeout(timeout);
          if (!frame.ok) {
            reject(new Error(frame.error?.message ?? "Gateway connect failed"));
            return;
          }
          this.connected = true;
          resolve();
          return;
        }

        if (frame.type === "res") {
          this.handleResponse(frame);
        }
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Gateway WebSocket error"));
      };

      ws.onclose = () => {
        this.connected = false;
        for (const [, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new Error("Gateway WebSocket closed"));
        }
        this.pending.clear();
      };
    }).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async request(method, params = {}) {
    await this.connect();
    const id = randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Gateway request timed out: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ type: "req", id, method, params });
    });
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    this.connected = false;
  }

  send(frame) {
    this.ws?.send(JSON.stringify(frame));
  }

  handleResponse(frame) {
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    if (frame.ok) {
      pending.resolve(frame.payload);
    } else {
      pending.reject(new Error(frame.error?.message ?? `Gateway error: ${pending.method}`));
    }
  }
}

export function createDefaultTransport(options = {}) {
  if (options.transport) return options.transport;
  const transport = options.transportType ?? env("FLOWDOWN_RUNTIME_TRANSPORT") ?? env("EASY_RUNTIME_TRANSPORT") ?? "cli";
  if (transport === "cli") return new CliGatewayTransport(options);
  if (transport === "http") return new HttpJsonGatewayTransport(options);
  if (transport === "websocket") return new WebSocketGatewayTransport(options);
  throw new Error(`Unknown runtime transport: ${transport}`);
}

function normaliseResponseFormat(options) {
  if (options.responseFormat) return options.responseFormat;
  if (options.schema) {
    return {
      type: "json_schema",
      name: options.schemaName,
      schema: options.schema,
    };
  }
  return "text";
}

function unwrapGatewayResponse(response, method) {
  if (isPlainObject(response) && typeof response.ok === "boolean" && ("payload" in response || "error" in response)) {
    if (response.ok) return response.payload;
    throw new Error(response.error?.message ?? response.message ?? `Gateway error: ${method}`);
  }
  return response;
}

function env(name) {
  return globalThis.process?.env?.[name];
}

function parseJsonEnv(name, fallback) {
  const value = env(name);
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}
