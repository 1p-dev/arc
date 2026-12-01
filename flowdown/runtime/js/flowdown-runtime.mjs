import { readFileSync as nodeReadFileSync } from "node:fs";
import { FlowdownVaultClient } from "./vault.mjs";

export { FlowdownVaultClient } from "./vault.mjs";

// Base per-RPC transport timeout. Most runtime calls return in well under a
// second, so 30s is a generous default. Overridable via env so an operator can
// widen it fleet-wide without recompiling artifacts.
const DEFAULT_TIMEOUT_MS = Number(globalThis.process?.env?.FLOWDOWN_RUNTIME_TIMEOUT_MS) || 30_000;

// flow.runtime.callAgent is the one RPC that legitimately blocks for the
// caller-supplied timeoutMs (the runtime holds the request open while a
// possibly tool-using subagent runs, then returns a structured result — a
// timed_out status is a SUCCESSFUL return, not a transport error). The
// transport timer must therefore outlast that wait, or it kills the child
// before the runtime can answer. For every other RPC the base timeout stands.
// Margin covers runtime round-trip + subagent teardown after its own deadline.
const CALL_AGENT_TIMEOUT_MARGIN_MS = 30_000;
function transportTimeoutFor(base, method, params) {
  if (
    method === "flow.runtime.callAgent" &&
    params &&
    typeof params.timeoutMs === "number" &&
    params.timeoutMs > 0
  ) {
    return Math.max(base, params.timeoutMs + CALL_AGENT_TIMEOUT_MARGIN_MS);
  }
  return base;
}

export class FlowdownRuntime {
  constructor(options = {}) {
    this.runId = requiredString(options.runId ?? env("PLAYER_ONE_RUN_ID"), "runId");
    this.runToken = optionalString(options.runToken ?? env("PLAYER_ONE_RUN_TOKEN"));
    this.workspaceId = optionalString(options.workspaceId ?? env("PLAYER_ONE_WORKSPACE_ID"));
    this.flowName = optionalString(
      options.flowName ?? env("PLAYER_ONE_FLOW_NAME") ?? env("PLAYER_ONE_FLOW_ID"),
    );
    this.agentId = optionalString(options.agentId ?? env("PLAYER_ONE_AGENT_ID"));
    this.input = options.input ?? parseJsonEnvOrPath("PLAYER_ONE_FLOW_INPUT_JSON", {});
    this.transport = options.transport ?? createDefaultTransport(options);
    this.vault =
      options.vault ??
      FlowdownVaultClient.fromEnv({
        ...options.vaultOptions,
        call: (method, params) => this.call(method, params),
      });
    // Keep the credential surface explicit in generated artifacts. `vault`
    // remains as a compatibility alias for already-built safe artifacts.
    this.credentials = this.vault;
    this.testMode = options.testMode ?? isTestMode();
  }

  static fromEnv(options = {}) {
    return new FlowdownRuntime(options);
  }

  async call(method, params = {}) {
    const response = await this.transport.request(method, this.withRun(params));
    return unwrapGatewayResponse(response, method);
  }

  // Accept BOTH positional and object form so artifacts written by the
  // compiler (or copied from earlier templates) work without re-spelling:
  //   rt.log("info", "msg", data)
  //   rt.log({ level: "info", message: "msg", data })
  async log(levelOrOptions, messageOrData, data) {
    let level = "info";
    let message;
    let logData = null;

    if (isPlainObject(levelOrOptions)) {
      level = levelOrOptions.level ?? "info";
      message = levelOrOptions.message;
      logData = levelOrOptions.data ?? null;
    } else if (typeof messageOrData === "string") {
      level = levelOrOptions;
      message = messageOrData;
      logData = data ?? null;
    } else {
      // rt.log("just a message", { ...data })
      message = levelOrOptions;
      logData = messageOrData ?? null;
    }

    return this.call("flow.runtime.log", {
      level,
      message: requiredString(message, "message"),
      data: logData,
    });
  }

  debug(message, data) {
    return this.log("debug", message, data);
  }
  info(message, data) {
    return this.log("info", message, data);
  }
  warn(message, data) {
    return this.log("warn", message, data);
  }
  error(message, data) {
    return this.log("error", message, data);
  }

  // Accept rt.status("text", data) AND rt.status({ message: "text", data }).
  // The legacy object key was `message`; map it to `statusText` for the RPC.
  async updateStatus(statusTextOrOptions, data) {
    let statusText;
    let statusData = data ?? null;
    if (isPlainObject(statusTextOrOptions)) {
      statusText =
        statusTextOrOptions.statusText ?? statusTextOrOptions.message ?? statusTextOrOptions.text;
      if (statusTextOrOptions.data !== undefined) statusData = statusTextOrOptions.data;
    } else {
      statusText = statusTextOrOptions;
    }
    return this.call("flow.runtime.updateStatus", {
      statusText: requiredString(statusText, "statusText"),
      data: statusData,
    });
  }

  status(statusTextOrOptions, data) {
    return this.updateStatus(statusTextOrOptions, data);
  }

  // Accept rt.progress(N, total, label) AND rt.progress({ completed, total, label }).
  async setProgress(completedOrOptions, totalOrOptions, label) {
    let completed;
    let opts;
    if (isPlainObject(completedOrOptions)) {
      completed = completedOrOptions.completed;
      opts = completedOrOptions;
    } else {
      completed = completedOrOptions;
      opts = isPlainObject(totalOrOptions) ? totalOrOptions : { total: totalOrOptions, label };
    }
    return this.call("flow.runtime.setProgress", {
      completed,
      total: opts.total ?? null,
      label: opts.label ?? null,
    });
  }

  progress(completedOrOptions, totalOrOptions, label) {
    return this.setProgress(completedOrOptions, totalOrOptions, label);
  }

  // Accept rt.event("type", payload) AND rt.event({ type, payload }).
  async emitEvent(typeOrOptions, payload) {
    let type;
    let eventPayload = payload ?? null;
    if (isPlainObject(typeOrOptions)) {
      type = typeOrOptions.type;
      if (typeOrOptions.payload !== undefined) eventPayload = typeOrOptions.payload;
    } else {
      type = typeOrOptions;
    }
    return this.call("flow.runtime.emitEvent", {
      type: requiredString(type, "type"),
      payload: eventPayload,
    });
  }

  event(typeOrOptions, payload) {
    return this.emitEvent(typeOrOptions, payload);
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
    // `skills`: optional array of skill names. The runtime resolves each to
    // its SKILL.md body and auto-prepends an instructional preamble to the
    // prompt. Replaces the older "tell the LLM to call skills_load" pattern
    // (which leaked <skills_load> tags into agent output -- see
    // flowdown-compiler-credentials § 6).
    const skills = normaliseSkillNames(options.skills);
    return this.call("flow.runtime.callAgent", {
      ...(agentId ? { agentId } : {}),
      prompt,
      timeoutMs: options.timeoutMs ?? undefined,
      responseFormat,
      maxValidationAttempts: options.maxValidationAttempts ?? undefined,
      metadata: options.metadata ?? null,
      ...(skills.length > 0 ? { skills } : {}),
    });
  }

  async callAgentText(prompt, options = {}) {
    return this.callAgent({
      ...options,
      prompt,
      responseFormat: "text",
    });
  }

  /**
   * Resolve skill names to their SKILL.md bodies. Returns
   *   { skills: [{ name, source, content }, ...] }
   *
   * For most artifacts you should just pass `skills: config.skills` into
   * `callAgent` / `callAgentText` / `callAgentJson` -- the runtime will
   * resolve and auto-prepend. Use this lower-level call only when you
   * want to inspect / cache / template the skill body yourself.
   */
  async resolveSkills(names) {
    return this.call("flow.runtime.skills.resolve", {
      names: normaliseSkillNames(names),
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

  /**
   * Inject a message into another agent session and wake it. The Concierge
   * uses this to surface a partner reply into the operator's session as an
   * [[e:inbound-flow-message]] turn. The caller builds the marker + body and
   * passes the full text as `message`; it is delivered verbatim. Pass a stable
   * `idempotencyKey` to make redelivery on retry a no-op.
   */
  async injectIntoSession(options) {
    if (!isPlainObject(options)) throw new Error("injectIntoSession options are required");
    return this.call("flow.runtime.injectIntoSession", {
      sessionKey: requiredString(options.sessionKey, "sessionKey"),
      message: requiredString(options.message, "message"),
      idempotencyKey: optionalString(options.idempotencyKey) ?? undefined,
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

  // ---------------------------------------------------------------------------
  // Flow Runtime v4 verbs
  // ---------------------------------------------------------------------------
  // The fifteen v4 verbs (SURFACE.md § 3) layered on top of the v3
  // transport. Each returns the runtime's payload as-is so the artifact
  // can branch on `correlationId`, `error`, etc. without further
  // unwrapping. SDK-side ergonomic helpers (sync wrappers that combine
  // fire+await) live below the raw bindings — they call the same
  // primitives.

  /** Per-run K/V state. `__rt.*` keys are runtime-reserved.
   *  Accepts either positional args (`state.get("key")`) or an
   *  options object (`state.get({key: "..."})`) — the templates and
   *  SURFACE.md examples use the object form. */
  state = {
    get: async (keyOrOpts) => {
      const key = typeof keyOrOpts === "string" ? keyOrOpts : keyOrOpts?.key;
      return this.call("flow.runtime.state.get", { key: requiredString(key, "key") });
    },
    set: async (keyOrOpts, value) => {
      const key = typeof keyOrOpts === "string" ? keyOrOpts : keyOrOpts?.key;
      const v = typeof keyOrOpts === "string" ? value : keyOrOpts?.value;
      return this.call("flow.runtime.state.set", {
        key: requiredString(key, "key"),
        value: v,
      });
    },
    delete: async (keyOrOpts) => {
      const key = typeof keyOrOpts === "string" ? keyOrOpts : keyOrOpts?.key;
      return this.call("flow.runtime.state.delete", { key: requiredString(key, "key") });
    },
  };

  /** ASK_AGENT — fire a passthrough/named-agent LLM call; resolves via ask.completed. */
  async askAgent(options) {
    if (!isPlainObject(options)) throw new Error("askAgent options are required");
    const skills = normaliseSkillNames(options.skills);
    return this.call("flow.runtime.askAgent", {
      agent: optionalString(options.agent) ?? undefined,
      prompt: requiredString(options.prompt, "prompt"),
      schema: options.schema ?? undefined,
      hardTimeoutMs: options.hardTimeoutMs ?? undefined,
      metadata: options.metadata ?? null,
      idempotencyKey: optionalString(options.idempotencyKey) ?? undefined,
      ...(skills.length > 0 ? { skills } : {}),
    });
  }

  /** ASK_HUMAN — fire a human-mediated question; resolves via ask.completed / ask.timeout / ask.failed. */
  async askHuman(options) {
    if (!isPlainObject(options)) throw new Error("askHuman options are required");
    if (!options.target) throw new Error("askHuman target is required");
    const skills = normaliseSkillNames(options.skills);
    return this.call("flow.runtime.askHuman", {
      target: options.target,
      goal: requiredString(options.goal, "goal"),
      schema: options.schema ?? undefined,
      ownerStep: optionalString(options.ownerStep) ?? undefined,
      mediator: options.mediator ?? undefined,
      // deliver:"inject" asks a driving AGENT session by injecting into its
      // transcript (no channel). Default (unset) resolves a channel and sends.
      deliver: options.deliver === "inject" ? "inject" : undefined,
      idleTimeoutMs: options.idleTimeoutMs ?? undefined,
      hardTimeoutMs: options.hardTimeoutMs ?? undefined,
      urgency: options.urgency ?? undefined,
      reason: optionalString(options.reason) ?? undefined,
      metadata: options.metadata ?? null,
      greeting: optionalString(options.greeting) ?? undefined,
      idempotencyKey: optionalString(options.idempotencyKey) ?? undefined,
      ...(skills.length > 0 ? { skills } : {}),
    });
  }

  /** ASK_FLOW — fire a sub-flow run; resolves via ask.completed on the child's terminal. */
  async askFlow(options) {
    if (!isPlainObject(options)) throw new Error("askFlow options are required");
    return this.call("flow.runtime.askFlow", {
      flowName: requiredString(options.flowName, "flowName"),
      input: options.input ?? {},
      schema: options.schema ?? undefined,
      hardTimeoutMs: options.hardTimeoutMs ?? undefined,
      metadata: options.metadata ?? null,
      callerStep: optionalString(options.callerStep) ?? undefined,
      idempotencyKey: optionalString(options.idempotencyKey) ?? undefined,
    });
  }

  /** NOTIFY_HUMAN — fire-and-forget delivery on the resolved channel. */
  async notifyHuman(options) {
    if (!isPlainObject(options)) throw new Error("notifyHuman options are required");
    if (!options.target) throw new Error("notifyHuman target is required");
    return this.call("flow.runtime.notifyHuman", {
      target: options.target,
      message: requiredString(options.message, "message"),
      urgency: options.urgency ?? undefined,
      reason: optionalString(options.reason) ?? undefined,
      subject: optionalString(options.subject) ?? undefined,
      idempotencyKey: optionalString(options.idempotencyKey) ?? undefined,
    });
  }

  /** WEBHOOK — register a one-shot URL the artifact can hand to an external
   *  service. Resolves with `{ok:true, name, url, correlationId, expiresAt}`
   *  on success, or `{ok:false, error, reason, feature?}` on failure (e.g.
   *  PLAYER_ONE_PUBLIC_URL not configured on this runtime).
   *
   *  Caller-supplied `correlationId` is what the matching `await({kind:"webhook",
   *  correlationId})` registers against. The runtime publishes a
   *  `webhook.fired` event with that correlationId when the external service
   *  POSTs to the URL, which wakes the wait. */
  webhook = {
    register: async (options) => {
      if (!isPlainObject(options)) throw new Error("webhook.register options are required");
      const correlationId =
        optionalString(options.correlationId) ?? `wh_${randomId().replace(/-/g, "")}`;
      return this.call("webhook.register", {
        correlationId,
        expiryMs: options.expiryMs ?? options.expiry ?? undefined,
        contentTypes: Array.isArray(options.contentTypes) ? options.contentTypes : undefined,
        maxBytes: options.maxBytes ?? undefined,
        ipAllowlist: Array.isArray(options.ipAllowlist) ? options.ipAllowlist : undefined,
      });
    },
    revoke: async (options) => {
      const name = typeof options === "string" ? options : options?.name;
      return this.call("webhook.revoke", {
        name: requiredString(name, "name"),
        reason: typeof options === "object" ? options?.reason : undefined,
      });
    },
  };

  /** ASKS.LIST — read pending_asks rows for visibility / diagnostics. */
  async asksList(options = {}) {
    return this.call("flow.runtime.asks.list", {
      ownerRunId: optionalString(options.ownerRunId) ?? undefined,
      status: optionalString(options.status) ?? undefined,
      limit: options.limit ?? undefined,
    });
  }

  /** Suspend the run until the matcher fires (or own timeout elapses).
   *  Note: this call returns shortly after the wait is registered;
   *  the artifact process is expected to exit 0 right after. The
   *  resume event arrives in a fresh invocation via PLAYER_ONE_RESUME_EVENT_JSON. */
  async awaitMatch(options) {
    if (!isPlainObject(options)) throw new Error("await options are required");
    if (!options.match) throw new Error("await match is required");
    return this.call("flow.runtime.awaitRegister", {
      match: options.match,
      timeoutMs: options.timeoutMs ?? undefined,
    });
  }

  // SURFACE.md verb names (snake_case) as aliases. The JS SDK's
  // canonical method names are camelCase; the verb names mirror the
  // runtime-side RPC labels so templates/examples can stay readable
  // and language-agnostic-looking. Both forms are supported.
  ask_agent(options) {
    return this.askAgent(options);
  }
  ask_human(options) {
    return this.askHuman(options);
  }
  ask_flow(options) {
    return this.askFlow(options);
  }
  notify_human(options) {
    return this.notifyHuman(options);
  }
  asks_list(options) {
    return this.asksList(options);
  }
  await(options) {
    return this.awaitMatch(options);
  }

  /** Mediator-side timer verbs (only the bound mediator session may call). */
  async touch(correlationId) {
    return this.call("flow.runtime.touch", {
      correlationId: requiredString(correlationId, "correlationId"),
    });
  }
  async extend(correlationId, addMs) {
    return this.call("flow.runtime.extend", {
      correlationId: requiredString(correlationId, "correlationId"),
      addMs: typeof addMs === "number" ? addMs : Number(addMs),
    });
  }

  /** Contacts — read-side only from flows; mutations are agent-tool-only. */
  contacts = {
    find: async (options = {}) =>
      this.call("flow.runtime.contacts.find", {
        workspaceId: requiredString(
          options.workspaceId ?? this.workspaceId ?? "default",
          "workspaceId",
        ),
        listId: optionalString(options.listId) ?? undefined,
        kind: optionalString(options.kind) ?? undefined,
        query: optionalString(options.query) ?? undefined,
        compact: options.compact === true ? true : undefined,
        // Paged retrieval: pass limit+offset and read {total,hasMore,nextOffset}
        // off the result, or pass all:true to get every member (paged
        // internally) — the right primitive for "reach the whole list".
        all: options.all === true ? true : undefined,
        limit: options.limit ?? undefined,
        offset: options.offset ?? undefined,
      }),
    get: async (id) =>
      this.call("flow.runtime.contacts.get", {
        id: requiredString(id, "id"),
      }),
    primary: async (options = {}) =>
      this.call("flow.runtime.contacts.primary", {
        workspaceId: requiredString(
          options.workspaceId ?? this.workspaceId ?? "default",
          "workspaceId",
        ),
        kind: optionalString(options.kind) ?? undefined,
      }),
    findByAddress: async (options) => {
      if (!isPlainObject(options)) throw new Error("contacts.findByAddress options are required");
      return this.call("flow.runtime.contacts.findByAddress", {
        channel: requiredString(options.channel, "channel"),
        address: requiredString(options.address, "address"),
        account: optionalString(options.account) ?? undefined,
      });
    },
  };

  /**
   * Convenience helpers parsed from the invocation environment. Not
   * separate RPCs — see SURFACE.md § 3 "SDK ergonomics note".
   */
  get reason() {
    return env("PLAYER_ONE_INVOCATION_REASON") ?? "trigger";
  }
  get resumeEvent() {
    return parseJsonEnvOrPath("PLAYER_ONE_RESUME_EVENT_JSON", null);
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

/**
 * A runtime call refused for something the CALLER got wrong, which the flow can
 * act on (#599). #597 made the bridge answer a permanent caller-input error
 * with a 4xx and a machine code instead of an opaque 500; until this, both
 * transports threw on any non-2xx, so the artifact could not tell that apart
 * from an internal fault and crashed either way.
 *
 * Discriminated by `name`, the way this codebase already identifies a typed
 * error across a package boundary, so an artifact's ON ERROR handler needs no
 * import to branch on it: `err.name === "FlowRuntimeCallerError"`, and
 * `err.error` carries the machine code.
 *
 * Only a 4xx whose body names a code is a refusal. A bare 4xx is still an
 * error: a code the bridge deliberately named is a contract, an unnamed status
 * is not, and treating one as the other would invent a promise nothing keeps.
 */
export class FlowRuntimeCallerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "FlowRuntimeCallerError";
    this.status = status;
    this.error = code;
  }
}

/** The machine code a bridge 4xx names, or null when it names none. */
function callerErrorCode(status, body) {
  if (!(status >= 400 && status < 500)) return null;
  const error = body && typeof body === "object" ? body.error : null;
  if (!error || typeof error !== "object") return null;
  const code = error.error;
  return typeof code === "string" && code ? code : null;
}

export class HttpJsonGatewayTransport {
  constructor(options = {}) {
    this.url = requiredString(options.url ?? env("PLAYER_ONE_GATEWAY_URL"), "gateway URL");
    this.token = optionalString(options.token ?? env("PLAYER_ONE_GATEWAY_TOKEN"));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch is not available; provide fetchImpl or a custom transport");
    }
  }

  async request(method, params = {}) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      transportTimeoutFor(this.timeoutMs, method, params),
    );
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
        const code = callerErrorCode(response.status, body);
        if (code) {
          throw new FlowRuntimeCallerError(response.status, code, body?.error?.message ?? code);
        }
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
    this.command =
      options.command ?? env("FLOWDOWN_CLI") ?? (this.cliPath ? process.execPath : "flowdown");
    this.commandArgsPrefix = options.commandArgsPrefix ?? (this.cliPath ? [this.cliPath] : []);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spawnImpl = options.spawnImpl ?? null;
  }

  async request(method, params = {}) {
    const { spawn } = await import("node:child_process");
    const spawnImpl = this.spawnImpl ?? spawn;
    // For a blocking callAgent the child CLI's own runtime request must also
    // outlast the agent run, so propagate the effective timeout down via env
    // (the CLI reads FLOWDOWN_RUNTIME_TIMEOUT_MS). Give the parent a small
    // head-start margin over the child so the child returns a clean error or
    // result rather than being killed mid-flight.
    const childTimeoutMs = transportTimeoutFor(this.timeoutMs, method, params);
    const parentTimeoutMs = childTimeoutMs + 5_000;
    const child = spawnImpl(
      this.command,
      [...this.commandArgsPrefix, "rpc", method, "--json-stdin"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, FLOWDOWN_RUNTIME_TIMEOUT_MS: String(childTimeoutMs) },
      },
    );

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`flowdown CLI timed out: ${method}`));
      }, parentTimeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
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
    this.url = requiredString(options.url ?? env("PLAYER_ONE_GATEWAY_URL"), "gateway URL");
    this.token = optionalString(
      options.token ?? env("PLAYER_ONE_GATEWAY_TOKEN") ?? env("PLAYER_ONE_RUN_TOKEN"),
    );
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
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, this.timeoutMs);

      ws.onopen = () => {
        // The runtime should send connect.challenge next. Some adapters may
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
                runToken: env("PLAYER_ONE_RUN_TOKEN") ?? undefined,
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
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error(`Gateway request timed out: ${method}`));
        },
        transportTimeoutFor(this.timeoutMs, method, params),
      );
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ type: "req", id, method, params });
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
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
  const transport =
    options.transportType ??
    env("FLOWDOWN_RUNTIME_TRANSPORT") ??
    env("PLAYER_ONE_RUNTIME_TRANSPORT") ??
    "cli";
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
  if (
    isPlainObject(response) &&
    typeof response.ok === "boolean" &&
    ("payload" in response || "error" in response)
  ) {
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

// Some inputs (large webhook payloads, etc) exceed the OS argv/env
// limit so flowArtifactRunner writes them to a temp file and passes
// the path instead via `<NAME>_PATH`. Read the file form first; fall
// back to the inline form for small payloads.
function parseJsonEnvOrPath(name, fallback) {
  // flowArtifactRunner writes large payloads to a temp file and passes
  // the path via `<NAME>_PATH` instead of inlining as `<NAME>_JSON`,
  // to dodge the OS argv/env size limit (~128KB). Read the file form
  // first; fall back to the inline form for small payloads.
  const pathName = `${name.replace(/_JSON$/, "")}_PATH`;
  const path = env(pathName);
  if (path) {
    try {
      return JSON.parse(nodeReadFileSync(path, "utf8"));
    } catch {
      // fall through to inline
    }
  }
  return parseJsonEnv(name, fallback);
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function isTestMode() {
  return (
    globalThis.process?.env?.FLOWDOWN_TEST_MODE === "1" ||
    globalThis.process?.env?.FLOWDOWN_ACCEPTANCE_SMOKE === "1" ||
    globalThis.process?.env?.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1"
  );
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normaliseSkillNames(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new Error("skills must be an array of skill names");
  }
  const out = [];
  for (const v of value) {
    if (typeof v !== "string") continue;
    const name = v.trim();
    if (!name) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}
