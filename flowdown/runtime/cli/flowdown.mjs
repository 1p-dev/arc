#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXIT_INVALID_INPUT = 2;
const EXIT_RUNTIME_FAILURE = 3;
const EXIT_AGENT_TIMEOUT = 4;
const EXIT_SCHEMA_FAILED = 5;
const EXIT_STOP_REQUESTED = 6;
const DEFAULT_TIMEOUT_MS = 30_000;
const LOCAL_RUNTIME_TOOL_DESCRIPTORS = {
  channel_send: {
    name: "channel_send",
    description: "Send a text message through an already configured Player One channel.",
    parameters: {
      type: "object",
      required: ["channel", "to", "text"],
      properties: {
        channel: { type: "string" },
        to: { type: "string" },
        text: { type: "string" },
        accountId: { type: "string" },
        idempotencyKey: { type: "string" },
      },
    },
  },
  operator_notify: {
    name: "operator_notify",
    description: "Send a one-way notification through the operator's configured channels.",
    parameters: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string" },
        urgency: { type: "string", enum: ["urgent", "normal", "low", "critical", "fyi"] },
        reason: { type: "string", description: "One-line reason required when urgency is urgent (max 200 chars)." },
      },
    },
  },
  operator_ask: {
    name: "operator_ask",
    description: "Ask the operator a question through configured channels and return a tracked request id.",
    parameters: {
      type: "object",
      required: ["question"],
      properties: {
        question: { type: "string" },
        context: { type: "string" },
        urgency: { type: "string", enum: ["urgent", "normal", "low", "critical", "fyi"] },
        reason: { type: "string", description: "One-line reason required when urgency is urgent (max 200 chars)." },
        timeoutMs: { type: "number" },
      },
    },
  },
  // Read-only job inspection (local-ai #3): what a scheduled status flow reads.
  job_list: {
    name: "job_list",
    description: "List jobs, newest first, with coordinator and member summary. Read-only.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "completed", "cancelled", "archived", "all"] },
        keywords: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
    },
  },
  job_status: {
    name: "job_status",
    description: "Summary of one job: counts, attention state, recommended actions and the task board. Read-only.",
    parameters: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string" },
        detail: { type: "array", items: { type: "string", enum: ["tasks", "runs", "messages"] } },
        taskId: { type: "string" },
      },
    },
  },
  worker_list: {
    name: "worker_list",
    description: "List persisted job worker sessions from the worker ledger, with counts. Read-only.",
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        runId: { type: "string" },
        taskId: { type: "string" },
        includeTerminal: { type: "boolean" },
        limit: { type: "number", minimum: 1, maximum: 500 },
      },
    },
  },
};

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return 0;
  }

  let payload;
  switch (command) {
    case "doctor":
      payload = await cmdDoctor(args);
      break;
    case "commands":
      payload = commandCatalogue();
      break;
    case "bindings":
      payload = await cmdBindings(args);
      break;
    case "rpc":
      payload = await cmdRpc(args, createTransport());
      break;
    case "log":
      payload = await cmdLog(args, createTransport());
      break;
    case "status":
      payload = await cmdStatus(args, createTransport());
      break;
    case "progress":
      payload = await cmdProgress(args, createTransport());
      break;
    case "event":
      payload = await cmdEvent(args, createTransport());
      break;
    case "call-agent":
      payload = await cmdCallAgent(args, createTransport());
      break;
    case "skills-resolve":
      payload = await cmdSkillsResolve(args, createTransport());
      break;
    case "tool":
    case "tools":
      payload = await cmdTool(args);
      break;
    case "result":
      payload = await cmdResult(args, createTransport());
      break;
    case "heartbeat":
      payload = await callRuntime(createTransport(), "flow.runtime.heartbeat", {});
      break;
    case "lint":
      // Lint is a pure static check on a FLOW.md file (parser + pass1
      // + format). No transport, no env vars — works from the agent's
      // exec tool or a plain dev shell.
      payload = await cmdLint(args);
      break;
    case "operator-notify":
      payload = await cmdOperatorNotify(args, createTransport());
      break;
    case "operator-ask":
      payload = await cmdOperatorAsk(args, createTransport());
      break;
    // ─── Flow Runtime v4 verbs ───
    case "ask-agent":
      payload = await cmdAskAgent(args, createTransport());
      break;
    case "ask-human":
      payload = await cmdAskHuman(args, createTransport());
      break;
    case "ask-flow":
      payload = await cmdAskFlow(args, createTransport());
      break;
    case "notify-human":
      payload = await cmdNotifyHuman(args, createTransport());
      break;
    case "asks-list":
      payload = await cmdAsksList(args, createTransport());
      break;
    case "await":
      payload = await cmdAwait(args, createTransport());
      break;
    case "touch":
      payload = await cmdTouch(args, createTransport());
      break;
    case "extend":
      payload = await cmdExtend(args, createTransport());
      break;
    case "state-get":
      payload = await cmdStateGet(args, createTransport());
      break;
    case "state-set":
      payload = await cmdStateSet(args, createTransport());
      break;
    case "state-delete":
      payload = await cmdStateDelete(args, createTransport());
      break;
    case "contacts-find":
      payload = await cmdContactsFind(args, createTransport());
      break;
    case "contacts-get":
      payload = await cmdContactsGet(args, createTransport());
      break;
    case "contacts-primary":
      payload = await cmdContactsPrimary(args, createTransport());
      break;
    case "contacts-find-by-address":
      payload = await cmdContactsFindByAddress(args, createTransport());
      break;
    default:
      throw new CliError(`unknown command: ${command}`, EXIT_INVALID_INPUT);
  }

  writeJson(payload);
  return exitCodeForPayload(payload);
}

async function cmdDoctor(args) {
  const parsed = parseOptions(args, {
    flags: ["json", "runtime"],
  });
  const endpoint = process.env.FLOWDOWN_RUNTIME_ENDPOINT || process.env.PLAYER_ONE_GATEWAY_URL || null;
  const cliPath = process.env.FLOWDOWN_CLI_PATH || process.argv[1] || null;
  const local = {
    ok: true,
    cli: {
      command: "flowdown",
      argv0: process.argv[0],
      script: process.argv[1] || null,
      cliPath,
      cliPathExists: cliPath ? fs.existsSync(cliPath) : false,
      cwd: process.cwd(),
      node: process.version,
    },
    env: {
      hasRuntimeEndpoint: Boolean(endpoint),
      hasRunId: Boolean(process.env.PLAYER_ONE_RUN_ID),
      hasRunToken: Boolean(process.env.PLAYER_ONE_RUN_TOKEN),
      hasCapabilityGrant: Boolean(process.env.FLOWDOWN_CAPABILITY_GRANT || process.env.FLOWDOWN_PROVIDER_GRANT),
      hasWorkspaceId: Boolean(process.env.PLAYER_ONE_WORKSPACE_ID),
      hasFlowName: Boolean(process.env.PLAYER_ONE_FLOW_NAME || process.env.PLAYER_ONE_FLOW_ID),
      hasAppDataDir: Boolean(process.env.FLOWDOWN_APP_DATA_DIR),
    },
    commands: commandCatalogue().commands,
  };

  if (!parsed.flags.runtime || !endpoint) return local;

  try {
    return {
      ...local,
      runtime: await callRuntime(createTransport(), "flow.runtime.doctor", {}),
    };
  } catch (err) {
    return {
      ...local,
      ok: false,
      runtime: {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function commandCatalogue() {
  return {
    commands: [
      { name: "doctor", purpose: "Check local CLI installation and optionally the runtime bridge." },
      { name: "bindings check", purpose: "Validate a bindings JSON file against binding-requirements.json." },
      { name: "rpc", purpose: "Call a documented runtime method directly." },
      { name: "log", purpose: "Append a runtime log entry." },
      { name: "status", purpose: "Update operator-facing run status." },
      { name: "progress", purpose: "Report batch progress." },
      { name: "event", purpose: "Emit a typed runtime event." },
      { name: "call-agent", purpose: "Call a Player One agent or passthrough LLM." },
      { name: "tool", purpose: "List, describe, probe, or call exposed Flowdown runtime tools." },
      { name: "result", purpose: "Save the final run result." },
      { name: "heartbeat", purpose: "Check stop status." },
      { name: "lint", purpose: "Static lint a FLOW.md (or PROVIDER.md) before compiling." },
      { name: "operator-notify", purpose: "Send an operator-facing notification (alias of `tool operator_notify`)." },
      { name: "operator-ask", purpose: "Ask the operator a question and wait for a tracked reply (alias of `tool operator_ask`)." },
      // Flow Runtime v4 — SURFACE.md § 3.
      { name: "ask-agent", purpose: "Fire an LLM call and resolve via ask.completed correlationId. v4." },
      { name: "ask-human", purpose: "Fire a human-mediated question. v4." },
      { name: "ask-flow", purpose: "Fire a sub-flow run; resolves via ask.completed when the child terminates. v4." },
      { name: "notify-human", purpose: "One-way push to a resolved target. v4." },
      { name: "asks-list", purpose: "List pending_asks rows for diagnostics. v4." },
      { name: "await", purpose: "Register an await on an EventMatcher; artifact should exit 0 after this call returns. v4." },
      { name: "touch", purpose: "Reset the idle deadline on a pending ask (mediator only). v4." },
      { name: "extend", purpose: "Push the hard deadline on a pending ask (mediator only). v4." },
      { name: "state-get", purpose: "Read per-run K/V state. v4." },
      { name: "state-set", purpose: "Write per-run K/V state (__rt.* is reserved). v4." },
      { name: "state-delete", purpose: "Delete a per-run state key. v4." },
      { name: "contacts-find", purpose: "List contacts in the directory. v4." },
      { name: "contacts-get", purpose: "Get a single contact by id. v4." },
      { name: "contacts-primary", purpose: "Get the primary contact for a kind (default operator). v4." },
      { name: "contacts-find-by-address", purpose: "Reverse lookup: channel+address → contact. v4." },
    ],
  };
}

async function cmdBindings(args) {
  const [subcommand, ...rest] = args;
  if (subcommand !== "check") {
    throw new CliError("bindings command must be: check", EXIT_INVALID_INPUT);
  }
  const parsed = parseOptions(rest, {
    values: ["requirements-file", "bindings-file", "bindings-json"],
  });
  const requirementsPath = requiredString(parsed.values["requirements-file"], "requirements-file");
  const requirements = readJsonFile(requirementsPath, "requirements-file");
  const bindings = parsed.values["bindings-json"] != null
    ? parseJson(parsed.values["bindings-json"], "bindings-json")
    : parsed.values["bindings-file"] != null
      ? readJsonFile(parsed.values["bindings-file"], "bindings-file")
      : {};
  return checkBindings(requirements, bindings, {
    requirementsFile: path.resolve(requirementsPath),
    bindingsFile: parsed.values["bindings-file"] ? path.resolve(parsed.values["bindings-file"]) : null,
  });
}

async function cmdRpc(args, transport) {
  const parsed = parseOptions(args, {
    flags: ["json-stdin"],
    values: ["json", "json-file"],
    positionals: ["method"],
  });
  const method = requiredString(parsed.positionals[0], "method");
  const params = await readPayloadFromOptions(parsed);
  return callRuntime(transport, method, params);
}

async function cmdLog(args, transport) {
  const parsed = parseOptions(args, {
    values: ["level", "data-json", "data-file"],
    positionals: ["message"],
    restAsLastPositional: true,
  });
  const data = readOptionalJson(parsed, "data");
  return callRuntime(transport, "flow.runtime.log", {
    level: parsed.values.level ?? "info",
    message: requiredString(parsed.positionals[0], "message"),
    data: data ?? null,
  });
}

async function cmdStatus(args, transport) {
  const parsed = parseOptions(args, {
    values: ["data-json", "data-file"],
    positionals: ["message"],
    restAsLastPositional: true,
  });
  const data = readOptionalJson(parsed, "data");
  return callRuntime(transport, "flow.runtime.updateStatus", {
    statusText: requiredString(parsed.positionals[0], "message"),
    data: data ?? null,
  });
}

async function cmdProgress(args, transport) {
  const parsed = parseOptions(args, {
    values: ["completed", "total", "label"],
  });
  return callRuntime(transport, "flow.runtime.setProgress", {
    completed: requiredNumber(parsed.values.completed, "completed"),
    total: parsed.values.total == null ? null : requiredNumber(parsed.values.total, "total"),
    label: parsed.values.label ?? null,
  });
}

async function cmdEvent(args, transport) {
  const parsed = parseOptions(args, {
    values: ["payload-json", "payload-file"],
    positionals: ["type"],
  });
  return callRuntime(transport, "flow.runtime.emitEvent", {
    type: requiredString(parsed.positionals[0], "type"),
    payload: readOptionalJson(parsed, "payload") ?? null,
  });
}

async function cmdCallAgent(args, transport) {
  const parsed = parseOptions(args, {
    values: [
      "agent",
      "prompt",
      "prompt-file",
      "schema-json",
      "schema-file",
      "schema-name",
      "timeout",
      "timeout-ms",
      "timeout-seconds",
      "max-validation-attempts",
      "metadata-json",
      "metadata-file",
    ],
    multi: ["skill"],
  });
  const prompt = parsed.values.prompt ?? readTextFileValue(parsed.values["prompt-file"], "prompt-file");
  const schema = readSchema(parsed);
  const metadata = readOptionalJson(parsed, "metadata");
  const skills = (parsed.multi?.skill ?? []).filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  return callRuntime(transport, "flow.runtime.callAgent", {
    agentId: parsed.values.agent ?? undefined,
    prompt: requiredString(prompt, "prompt"),
    timeoutMs: parseOptionalTimeout(parsed),
    responseFormat: schema
      ? {
        type: "json_schema",
        name: parsed.values["schema-name"] ?? undefined,
        schema,
      }
      : "text",
    maxValidationAttempts: parsed.values["max-validation-attempts"] == null
      ? undefined
      : requiredNumber(parsed.values["max-validation-attempts"], "max-validation-attempts"),
    metadata: metadata ?? null,
    ...(skills.length > 0 ? { skills } : {}),
  });
}

async function cmdSkillsResolve(args, transport) {
  const parsed = parseOptions(args, {
    multi: ["skill"],
  });
  const names = (parsed.multi?.skill ?? []).filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  if (names.length === 0) throw new Error("at least one --skill <name> is required");
  return callRuntime(transport, "flow.runtime.skills.resolve", { names });
}

async function cmdResult(args, transport) {
  const parsed = parseOptions(args, {
    values: ["json", "file"],
    positionals: ["value"],
  });
  let result;
  if (parsed.values.json != null || parsed.values.file != null) {
    result = readOptionalJson(parsed, "") ?? null;
  } else {
    const value = requiredString(parsed.positionals[0], "result");
    result = fs.existsSync(value) ? readJsonFile(value, "result") : parseJson(value, "result");
  }
  return callRuntime(transport, "flow.runtime.saveResult", { result });
}

// ---------------------------------------------------------------------------
// Flow Runtime v4 verbs — see private-repo/1p/plans/runtime/PLAN.md § 3.
//
// Each command is a thin args-parser → callRuntime adapter. The
// equivalent SDK methods live on FlowdownRuntime (in
// flowdown-runtime.mjs); the CLI surface is the language-agnostic
// path artifacts can take without an SDK.
// ---------------------------------------------------------------------------

async function cmdAskAgent(args, transport) {
  const parsed = parseOptions(args, {
    values: [
      "agent", "prompt", "prompt-file", "schema-json", "schema-file",
      "hard-timeout-ms", "metadata-json", "metadata-file", "idempotency-key",
    ],
  });
  const prompt = parsed.values.prompt ?? readTextFileValue(parsed.values["prompt-file"], "prompt-file");
  const schema = readSchema(parsed);
  const metadata = readOptionalJson(parsed, "metadata");
  return callRuntime(transport, "flow.runtime.askAgent", {
    agent: parsed.values.agent ?? undefined,
    prompt: requiredString(prompt, "prompt"),
    schema: schema ?? undefined,
    hardTimeoutMs: parsed.values["hard-timeout-ms"] == null
      ? undefined
      : requiredNumber(parsed.values["hard-timeout-ms"], "hard-timeout-ms"),
    metadata: metadata ?? null,
    idempotencyKey: parsed.values["idempotency-key"] ?? undefined,
  });
}

async function cmdAskHuman(args, transport) {
  const parsed = parseOptions(args, {
    values: [
      "target-json", "target-file",
      "goal", "goal-file",
      "schema-json", "schema-file",
      "mediator-json",
      "idle-timeout-ms", "hard-timeout-ms",
      "urgency", "reason",
      "metadata-json", "metadata-file",
      "greeting", "greeting-file",
      "idempotency-key",
    ],
  });
  const target = readRequiredJson(parsed, "target");
  const goal = parsed.values.goal ?? readTextFileValue(parsed.values["goal-file"], "goal-file");
  const schema = readSchema(parsed);
  const mediator = parsed.values["mediator-json"]
    ? parseJson(parsed.values["mediator-json"], "mediator-json")
    : undefined;
  const greeting = parsed.values.greeting
    ?? (parsed.values["greeting-file"]
      ? readTextFileValue(parsed.values["greeting-file"], "greeting-file")
      : undefined);
  const metadata = readOptionalJson(parsed, "metadata");
  return callRuntime(transport, "flow.runtime.askHuman", {
    target,
    goal: requiredString(goal, "goal"),
    schema: schema ?? undefined,
    mediator,
    idleTimeoutMs: parsed.values["idle-timeout-ms"] == null
      ? undefined
      : requiredNumber(parsed.values["idle-timeout-ms"], "idle-timeout-ms"),
    hardTimeoutMs: parsed.values["hard-timeout-ms"] == null
      ? undefined
      : requiredNumber(parsed.values["hard-timeout-ms"], "hard-timeout-ms"),
    urgency: parsed.values.urgency ?? undefined,
    ...(parsed.values.reason != null ? { reason: parsed.values.reason } : {}),
    metadata: metadata ?? null,
    greeting: greeting ?? undefined,
    idempotencyKey: parsed.values["idempotency-key"] ?? undefined,
  });
}

async function cmdAskFlow(args, transport) {
  const parsed = parseOptions(args, {
    values: [
      "flow-name", "input-json", "input-file",
      "schema-json", "schema-file",
      "hard-timeout-ms", "metadata-json", "metadata-file",
      "caller-step", "idempotency-key",
    ],
  });
  const input = readOptionalJson(parsed, "input") ?? {};
  const schema = readSchema(parsed);
  const metadata = readOptionalJson(parsed, "metadata");
  return callRuntime(transport, "flow.runtime.askFlow", {
    flowName: requiredString(parsed.values["flow-name"], "flow-name"),
    input,
    schema: schema ?? undefined,
    hardTimeoutMs: parsed.values["hard-timeout-ms"] == null
      ? undefined
      : requiredNumber(parsed.values["hard-timeout-ms"], "hard-timeout-ms"),
    metadata: metadata ?? null,
    callerStep: parsed.values["caller-step"] ?? undefined,
    idempotencyKey: parsed.values["idempotency-key"] ?? undefined,
  });
}

async function cmdNotifyHuman(args, transport) {
  const parsed = parseOptions(args, {
    values: [
      "target-json", "target-file",
      "message", "message-file",
      "urgency", "reason", "idempotency-key",
    ],
  });
  const target = readRequiredJson(parsed, "target");
  const message = parsed.values.message
    ?? readTextFileValue(parsed.values["message-file"], "message-file");
  return callRuntime(transport, "flow.runtime.notifyHuman", {
    target,
    message: requiredString(message, "message"),
    urgency: parsed.values.urgency ?? undefined,
    ...(parsed.values.reason != null ? { reason: parsed.values.reason } : {}),
    idempotencyKey: parsed.values["idempotency-key"] ?? undefined,
  });
}

async function cmdAsksList(args, transport) {
  const parsed = parseOptions(args, {
    values: ["owner-run-id", "status", "limit"],
  });
  return callRuntime(transport, "flow.runtime.asks.list", {
    ownerRunId: parsed.values["owner-run-id"] ?? undefined,
    status: parsed.values.status ?? undefined,
    limit: parsed.values.limit == null ? undefined : requiredNumber(parsed.values.limit, "limit"),
  });
}

async function cmdAwait(args, transport) {
  // `flowdown await --match-json '...'` or `--match-file path`
  // Registers the wait server-side. The artifact is expected to exit 0
  // immediately after this call returns successfully — the runtime
  // re-spawns the artifact when a matching event fires.
  const parsed = parseOptions(args, {
    values: ["match-json", "match-file", "timeout-ms"],
  });
  const match = readRequiredJson(parsed, "match");
  return callRuntime(transport, "flow.runtime.awaitRegister", {
    match,
    timeoutMs: parsed.values["timeout-ms"] == null
      ? undefined
      : requiredNumber(parsed.values["timeout-ms"], "timeout-ms"),
  });
}

async function cmdTouch(args, transport) {
  const parsed = parseOptions(args, { positionals: ["correlationId"] });
  return callRuntime(transport, "flow.runtime.touch", {
    correlationId: requiredString(parsed.positionals[0], "correlationId"),
  });
}

async function cmdExtend(args, transport) {
  const parsed = parseOptions(args, {
    values: ["add-ms"],
    positionals: ["correlationId"],
  });
  return callRuntime(transport, "flow.runtime.extend", {
    correlationId: requiredString(parsed.positionals[0], "correlationId"),
    addMs: requiredNumber(parsed.values["add-ms"], "add-ms"),
  });
}

async function cmdStateGet(args, transport) {
  const parsed = parseOptions(args, { positionals: ["key"] });
  return callRuntime(transport, "flow.runtime.state.get", {
    key: requiredString(parsed.positionals[0], "key"),
  });
}

async function cmdStateSet(args, transport) {
  const parsed = parseOptions(args, {
    values: ["value-json", "value-file"],
    positionals: ["key"],
  });
  const value = readOptionalJson(parsed, "value");
  return callRuntime(transport, "flow.runtime.state.set", {
    key: requiredString(parsed.positionals[0], "key"),
    value: value === undefined ? null : value,
  });
}

async function cmdStateDelete(args, transport) {
  const parsed = parseOptions(args, { positionals: ["key"] });
  return callRuntime(transport, "flow.runtime.state.delete", {
    key: requiredString(parsed.positionals[0], "key"),
  });
}

async function cmdContactsFind(args, transport) {
  // --workspace-id retained in the values list so existing scripts
  // that pass it don't error -- runtime ignores workspaceId since
  // 2026-05-17 (contacts are list-scoped, not workspace-scoped).
  const parsed = parseOptions(args, {
    flags: ["compact"],
    values: ["workspace-id", "list-id", "kind", "query", "limit"],
  });
  return callRuntime(transport, "flow.runtime.contacts.find", {
    listId: parsed.values["list-id"] ?? undefined,
    kind: parsed.values.kind ?? undefined,
    query: parsed.values.query ?? undefined,
    compact: parsed.flags.compact ? true : undefined,
    limit: parsed.values.limit == null ? undefined : requiredNumber(parsed.values.limit, "limit"),
  });
}

async function cmdContactsGet(args, transport) {
  const parsed = parseOptions(args, { positionals: ["id"] });
  return callRuntime(transport, "flow.runtime.contacts.get", {
    id: requiredString(parsed.positionals[0], "id"),
  });
}

async function cmdContactsPrimary(args, transport) {
  // --workspace-id accepted but ignored (back-compat); contacts are
  // list-scoped since 2026-05-17.
  const parsed = parseOptions(args, { values: ["workspace-id", "list-id", "kind"] });
  return callRuntime(transport, "flow.runtime.contacts.primary", {
    listId: parsed.values["list-id"] ?? undefined,
    kind: parsed.values.kind ?? undefined,
  });
}

async function cmdContactsFindByAddress(args, transport) {
  const parsed = parseOptions(args, {
    values: ["channel", "address", "account"],
  });
  return callRuntime(transport, "flow.runtime.contacts.findByAddress", {
    channel: requiredString(parsed.values.channel, "channel"),
    address: requiredString(parsed.values.address, "address"),
    account: parsed.values.account ?? undefined,
  });
}

// readRequiredJson — same shape as readOptionalJson but throws when
// neither --foo-json nor --foo-file is supplied. Used by commands
// where the payload is mandatory (ask-human target, await match).
function readRequiredJson(parsed, prefix) {
  const value = readOptionalJson(parsed, prefix);
  if (value === undefined || value === null) {
    throw new CliError(`--${prefix}-json or --${prefix}-file is required`, EXIT_INVALID_INPUT);
  }
  return value;
}

async function cmdLint(args) {
  // `flowdown lint <path> [--flows-dir PATH]`
  //
  // Pure local static check on a FLOW.md file. Imports the bundled lint
  // subset of the flowdown TS lib (`./lib/lint.mjs`, produced by the
  // runtime build) and runs parser + pass1 + format
  // in-process. No transport, no runtime, no env vars — works from the
  // agent's exec tool or a plain dev shell, even when the runtime is
  // down. The runtime RPC handler at plugin/src/tools/flowdown-lint.ts
  // still exists for the UI path; it imports the same TS sources.
  const parsed = parseOptions(args, {
    values: ["flows-dir", "workspace-id"], // workspace-id accepted for back-compat; ignored
    positionals: ["path"],
  });
  const rawPath = requiredString(parsed.positionals[0], "path");
  const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);

  const lint = await loadLocalLintLib();
  const files = findFlowFiles(target);
  if (files.length === 0) {
    throw new CliError(`No FLOW.md files found at "${rawPath}"`, EXIT_INVALID_INPUT);
  }

  // Pre-parse every flow so cross-flow rules (RUN FLOW targets) can resolve.
  const allParsed = files.length > 1
    ? files.map((f) => lint.parseFlow(fs.readFileSync(f, "utf-8"), path.basename(f)))
    : null;

  const flowsDirOverride = parsed.values["flows-dir"]
    ? (path.isAbsolute(parsed.values["flows-dir"])
        ? parsed.values["flows-dir"]
        : path.resolve(process.cwd(), parsed.values["flows-dir"]))
    : undefined;

  const results = files.map((file) => {
    const content = fs.readFileSync(file, "utf-8");
    const flow = lint.parseFlow(content, path.basename(file));
    // V2 layout puts every flow at flows/<name>/FLOW.md, so the
    // grandparent dir is the canonical root for RUN FLOW resolution.
    const flowsDir = flowsDirOverride ?? path.dirname(path.dirname(file));
    const pass1Results = lint.runPass1(flow, {
      flowsDir,
      allFlows: allParsed ?? undefined,
      filePath: file,
      rawContent: content,
    });
    return lint.formatJSON(path.basename(file), flow, pass1Results, null);
  });

  return results.length === 1 ? results[0] : results;
}

// Resolve and dynamic-import the bundled lint module. Two candidate
// locations are checked because the plugin build emits to both
// `flowdown/runtime/lib/lint.mjs` (alongside the source CLI; shipped by
// deploy-mai.sh) and `plugin/dist/flowdown/lib/lint.mjs` (Docker /
// bundled install). The CLI file may run from either.
async function loadLocalLintLib() {
  // Use fileURLToPath, not URL.pathname — on Windows the pathname starts
  // with a stray "/" before the drive letter, which then double-prefixes
  // when path.resolve runs.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "lib", "lint.mjs"),       // flowdown/runtime/lib/lint.mjs
    path.resolve(here, "..", "..", "lib", "lint.mjs"), // plugin/dist/flowdown/lib/lint.mjs
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return import(new URL(`file://${candidate.replace(/\\/g, "/")}`).href);
    }
  }
  throw new CliError(
    `flowdown lint library bundle not found. Tried: ${candidates.join(", ")}. ` +
    `Rebuild the runtime and redeploy.`,
    EXIT_RUNTIME_FAILURE,
  );
}

// Walk a path argument into one or more FLOW.md files.
//   - Absolute path to a *.flow.md / FLOW.md file → that file
//   - Directory → every FLOW.md found underneath (recursive)
// Matches the runtime handler's behaviour.
function findFlowFiles(target) {
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) return /(?:flow\.md|FLOW\.md)$/i.test(target) ? [target] : [];
  if (!stat.isDirectory()) return [];
  const out = [];
  function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && /(?:flow\.md|FLOW\.md)$/i.test(entry.name)) out.push(full);
      else if (entry.isDirectory() && !entry.name.startsWith(".")) visit(full);
    }
  }
  visit(target);
  return out;
}

async function cmdOperatorNotify(args, transport) {
  // `flowdown operator-notify --message TEXT [--urgency urgent|normal|low] [--reason TEXT]`
  // Thin alias for the operator_notify runtime tool. Use this directly
  // from artifacts (or as a CLI for diagnostics); under the hood it
  // goes through flow.runtime.tools.call exactly like
  // `flowdown tool operator_notify --json '{...}'` does.
  const parsed = parseOptions(args, {
    values: ["message", "urgency", "reason", "channels"],
  });
  const message = requiredString(parsed.values.message, "message");
  const urgency = parsed.values.urgency ?? undefined;
  const reason = parsed.values.reason ?? undefined;
  const channels = parsed.values.channels ? parsed.values.channels.split(",").map((c) => c.trim()).filter(Boolean) : undefined;
  return callRuntime(transport, "flow.runtime.tools.call", {
    name: "operator_notify",
    input: {
      message,
      ...(urgency != null ? { urgency } : {}),
      ...(reason != null ? { reason } : {}),
      ...(channels != null ? { channels } : {}),
    },
  });
}

async function cmdOperatorAsk(args, transport) {
  // `flowdown operator-ask --message TEXT [--urgency urgent|normal|low] [--reason TEXT] [--correlation-id ID] [--timeout-ms N]`
  // Thin alias for the operator_ask runtime tool. Same shape as
  // operator-notify above.
  const parsed = parseOptions(args, {
    values: ["message", "urgency", "reason", "correlation-id", "timeout-ms", "channels"],
  });
  const message = requiredString(parsed.values.message, "message");
  const urgency = parsed.values.urgency ?? undefined;
  const reason = parsed.values.reason ?? undefined;
  const correlationId = parsed.values["correlation-id"] ?? undefined;
  const timeoutMs = parsed.values["timeout-ms"] == null
    ? undefined
    : requiredNumber(parsed.values["timeout-ms"], "timeout-ms");
  const channels = parsed.values.channels ? parsed.values.channels.split(",").map((c) => c.trim()).filter(Boolean) : undefined;
  return callRuntime(transport, "flow.runtime.tools.call", {
    name: "operator_ask",
    input: {
      message,
      ...(urgency != null ? { urgency } : {}),
      ...(reason != null ? { reason } : {}),
      ...(correlationId != null ? { correlationId } : {}),
      ...(timeoutMs != null ? { timeoutMs } : {}),
      ...(channels != null ? { channels } : {}),
    },
  });
}

async function cmdTool(args) {
  const [first, ...rest] = args;
  if (!first) throw new CliError("tool command requires list, describe, probe, or a tool name", EXIT_INVALID_INPUT);
  const hasEndpoint = Boolean(process.env.FLOWDOWN_RUNTIME_ENDPOINT || process.env.PLAYER_ONE_GATEWAY_URL);

  if (first === "list") {
    if (!hasEndpoint) {
      return {
        tools: Object.values(LOCAL_RUNTIME_TOOL_DESCRIPTORS),
        runtimeReachable: false,
        source: "local_cli_contract",
      };
    }
    return callRuntime(createTransport(), "flow.runtime.tools.list", {});
  }

  if (first === "describe") {
    const name = requiredString(rest[0], "tool name");
    if (!hasEndpoint) {
      return {
        tool: getLocalRuntimeTool(name),
        runtimeReachable: false,
        source: "local_cli_contract",
      };
    }
    return callRuntime(createTransport(), "flow.runtime.tools.describe", { name });
  }

  if (first === "probe") {
    const [name, ...probeArgs] = rest;
    const parsed = parseOptions(probeArgs, {
      flags: ["live"],
      values: ["json", "json-file"],
    });
    const input = await readPayloadFromOptions(parsed);
    if (!hasEndpoint && !parsed.flags.live) {
      const tool = getLocalRuntimeTool(requiredString(name, "tool name"));
      return {
        ok: true,
        status: "dry_run",
        tool: tool.name,
        requestShape: tool.parameters,
        runtimeReachable: false,
        source: "local_cli_contract",
        message: "Tool contract is documented locally. No runtime bridge was contacted.",
      };
    }
    return callRuntime(createTransport(), "flow.runtime.tools.probe", {
      name: requiredString(name, "tool name"),
      live: parsed.flags.live === true,
      input,
    });
  }

  const parsed = parseOptions(rest, {
    flags: ["json-stdin"],
    values: ["json", "json-file"],
  });
  const input = await readPayloadFromOptions(parsed);
  return callRuntime(createTransport(), "flow.runtime.tools.call", {
    name: first,
    input,
  });
}

async function callRuntime(transport, method, params) {
  const response = await transport.request(method, withRunContext(params));
  return unwrapGatewayResponse(response, method);
}

function createTransport() {
  const endpoint = process.env.FLOWDOWN_RUNTIME_ENDPOINT || process.env.PLAYER_ONE_GATEWAY_URL;
  if (!endpoint) {
    throw new CliError("FLOWDOWN_RUNTIME_ENDPOINT or PLAYER_ONE_GATEWAY_URL is required", EXIT_RUNTIME_FAILURE);
  }
  if (/^https?:\/\//i.test(endpoint)) {
    return new HttpJsonTransport({
      endpoint,
      grant: process.env.FLOWDOWN_CAPABILITY_GRANT || process.env.FLOWDOWN_PROVIDER_GRANT,
      token: process.env.PLAYER_ONE_GATEWAY_TOKEN || process.env.PLAYER_ONE_RUN_TOKEN,
      timeoutMs: Number(process.env.FLOWDOWN_RUNTIME_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    });
  }
  if (/^(pipe|unix):\/\//i.test(endpoint)) {
    throw new CliError(`${endpoint.split(":")[0]} transport is not implemented yet`, EXIT_RUNTIME_FAILURE);
  }
  throw new CliError(`unsupported runtime endpoint: ${endpoint}`, EXIT_RUNTIME_FAILURE);
}

class HttpJsonTransport {
  constructor(options) {
    this.endpoint = options.endpoint;
    this.grant = options.grant;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs;
  }

  async request(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.grant ? { "X-Flowdown-Grant": this.grant } : {}),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        // A 4xx that names a machine code is a refusal the flow can act on
        // (#599), not an internal fault. Same class name as the js transport's,
        // matched by `name` rather than by import: the two files are vendored
        // separately and share nothing. A bare 4xx stays a plain failure --
        // a named code is a contract, an unnamed status is not.
        const code = callerErrorCode(response.status, body);
        if (code) {
          const refusal = new Error(body?.error?.message ?? code);
          refusal.name = "FlowRuntimeCallerError";
          refusal.status = response.status;
          refusal.error = code;
          refusal.exitCode = EXIT_RUNTIME_FAILURE;
          throw refusal;
        }
        throw new CliError(`runtime HTTP ${response.status}: ${JSON.stringify(body)}`, EXIT_RUNTIME_FAILURE);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The machine code a bridge 4xx names, or null when it names none (#599). */
function callerErrorCode(status, body) {
  if (!(status >= 400 && status < 500)) return null;
  const error = body && typeof body === "object" ? body.error : null;
  if (!error || typeof error !== "object") return null;
  const code = error.error;
  return typeof code === "string" && code ? code : null;
}

function withRunContext(params) {
  return {
    ...params,
    runId: params.runId ?? process.env.PLAYER_ONE_RUN_ID,
    runToken: params.runToken ?? process.env.PLAYER_ONE_RUN_TOKEN,
    capabilityGrant: params.capabilityGrant ?? process.env.FLOWDOWN_CAPABILITY_GRANT ?? process.env.FLOWDOWN_PROVIDER_GRANT,
  };
}

function unwrapGatewayResponse(response, method) {
  if (isPlainObject(response) && typeof response.ok === "boolean" && ("payload" in response || "error" in response)) {
    if (response.ok) return response.payload;
    throw new CliError(response.error?.message ?? response.message ?? `runtime error: ${method}`, EXIT_RUNTIME_FAILURE);
  }
  return response;
}

function exitCodeForPayload(payload) {
  if (!isPlainObject(payload)) return 0;
  if (payload.stopRequested === true) return EXIT_STOP_REQUESTED;
  if (payload.timedOut === true || payload.status === "timed_out") return EXIT_AGENT_TIMEOUT;
  if (payload.status === "invalid_response") return EXIT_SCHEMA_FAILED;
  return 0;
}

function parseOptions(args, spec = {}) {
  const parsed = {
    flags: {},
    values: {},
    positionals: [],
    multi: {},
  };
  const flags = new Set(spec.flags ?? []);
  const values = new Set(spec.values ?? []);
  const multi = new Set(spec.multi ?? []);
  for (const m of multi) parsed.multi[m] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      parsed.positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      parsed.positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.has(name)) {
      parsed.flags[name] = true;
      continue;
    }
    if (multi.has(name)) {
      const value = args[++i];
      if (value == null) throw new CliError(`--${name} requires a value`, EXIT_INVALID_INPUT);
      parsed.multi[name].push(value);
      continue;
    }
    if (!values.has(name)) {
      throw new CliError(`unknown option: --${name}`, EXIT_INVALID_INPUT);
    }
    const value = args[++i];
    if (value == null) throw new CliError(`--${name} requires a value`, EXIT_INVALID_INPUT);
    parsed.values[name] = value;
  }

  if (spec.restAsLastPositional && parsed.positionals.length > 1) {
    parsed.positionals = [parsed.positionals.join(" ")];
  }

  return parsed;
}

async function readPayloadFromOptions(parsed) {
  if (parsed.flags["json-stdin"]) {
    return parseJson(await readStdin(), "stdin");
  }
  if (parsed.values.json != null) return parseJson(parsed.values.json, "json");
  if (parsed.values["json-file"] != null) return readJsonFile(parsed.values["json-file"], "json-file");
  return {};
}

function readOptionalJson(parsed, prefix) {
  const jsonKey = prefix ? `${prefix}-json` : "json";
  const fileKey = prefix ? `${prefix}-file` : "file";
  if (parsed.values[jsonKey] != null) return parseJson(parsed.values[jsonKey], jsonKey);
  if (parsed.values[fileKey] != null) return readJsonFile(parsed.values[fileKey], fileKey);
  return undefined;
}

function readSchema(parsed) {
  if (parsed.values["schema-json"] != null) return parseJson(parsed.values["schema-json"], "schema-json");
  if (parsed.values["schema-file"] != null) return readJsonFile(parsed.values["schema-file"], "schema-file");
  return null;
}

function parseOptionalTimeout(parsed) {
  if (parsed.values["timeout-seconds"] != null) {
    return requiredNumber(parsed.values["timeout-seconds"], "timeout-seconds") * 1000;
  }
  const value = parsed.values["timeout-ms"] ?? parsed.values.timeout;
  return value == null ? undefined : requiredNumber(value, "timeout");
}

function readTextFileValue(filePath, name) {
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new CliError(`failed to read ${name}: ${err.message}`, EXIT_INVALID_INPUT);
  }
}

function readJsonFile(filePath, name) {
  return parseJson(readTextFileValue(filePath, name), name);
}

function parseJson(value, name) {
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new CliError(`${name} must be valid JSON: ${err.message}`, EXIT_INVALID_INPUT);
  }
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new CliError(`${name} is required`, EXIT_INVALID_INPUT);
  }
  return value.trim();
}

function requiredNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new CliError(`${name} must be a number`, EXIT_INVALID_INPUT);
  }
  return number;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function checkBindings(requirements, bindings, meta) {
  const slots = normaliseBindingRequirements(requirements);
  const bindingObject = isPlainObject(bindings) ? bindings : {};
  const missing = [];
  const present = [];
  const optionalMissing = [];

  for (const slot of slots) {
    const found = hasBindingValue(bindingObject, slot.name);
    if (found) {
      present.push(slot.name);
    } else if (slot.required) {
      missing.push(slot);
    } else {
      optionalMissing.push(slot.name);
    }
  }

  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? "ready" : "missing_required_bindings",
    files: meta,
    requiredCount: slots.filter((slot) => slot.required).length,
    present,
    optionalMissing,
    missing: missing.map((slot) => ({
      name: slot.name,
      sourcePhrase: slot.sourcePhrase ?? null,
      kind: slot.kind ?? null,
      prompt: slot.prompt ?? humaniseBindingName(slot.name),
    })),
  };
}

function normaliseBindingRequirements(requirements) {
  const candidates = Array.isArray(requirements)
    ? requirements
    : Array.isArray(requirements?.slots)
      ? requirements.slots
      : Array.isArray(requirements?.bindings)
        ? requirements.bindings
        : Array.isArray(requirements?.requirements)
          ? requirements.requirements
          : [];
  return candidates
    .filter(isPlainObject)
    .map((slot) => {
      const name = String(slot.name ?? slot.slot ?? slot.id ?? slot.bindingSlot ?? "").trim();
      if (!name) return null;
      return {
        name,
        required: slot.required !== false && slot.optional !== true,
        sourcePhrase: typeof slot.sourcePhrase === "string" ? slot.sourcePhrase : undefined,
        kind: typeof slot.kind === "string" ? slot.kind : undefined,
        prompt: typeof slot.prompt === "string" ? slot.prompt : undefined,
      };
    })
    .filter(Boolean);
}

function hasBindingValue(bindings, dottedName) {
  const parts = dottedName.split(".").filter(Boolean);
  let current = bindings;
  for (const part of parts) {
    if (!isPlainObject(current) || !(part in current)) return false;
    current = current[part];
  }
  return current !== undefined && current !== null && current !== "";
}

function humaniseBindingName(name) {
  const spaced = name
    .replace(/^llm:/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim();
  if (!spaced) return "Missing binding";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function getLocalRuntimeTool(name) {
  const tool = LOCAL_RUNTIME_TOOL_DESCRIPTORS[name];
  if (!tool) throw new CliError(`runtime tool not available: ${name}`, EXIT_INVALID_INPUT);
  return tool;
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function writeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload ?? null, null, 2)}\n`);
}

function printUsage() {
  process.stdout.write(`flowdown runtime CLI

Usage:
  flowdown rpc <method> --json-stdin
  flowdown doctor [--runtime]
  flowdown bindings check --requirements-file FILE [--bindings-file FILE]
  flowdown log [--level info] <message> [--data-json JSON]
  flowdown status <message> [--data-json JSON]
  flowdown progress --completed N [--total N] [--label TEXT]
  flowdown event <type> [--payload-json JSON]
  flowdown call-agent --prompt-file FILE [--agent ID] [--schema-file FILE] [--timeout MS]
  flowdown tool list
  flowdown tool describe <tool-name>
  flowdown tool probe <tool-name> [--live]
  flowdown tool <tool-name> --json JSON
  flowdown result <result.json>
  flowdown heartbeat

Flow Runtime v4 — SURFACE.md § 3:
  flowdown ask-agent --prompt-file FILE [--agent ID] [--schema-file FILE]
                     [--hard-timeout-ms MS] [--metadata-json JSON]
  flowdown ask-human --target-json '...' --goal TEXT [--schema-file FILE]
                     [--urgency urgent|normal|low] [--reason TEXT]
                     [--idle-timeout-ms MS] [--hard-timeout-ms MS] [--greeting TEXT]
  flowdown ask-flow  --flow-name NAME [--input-json '...'] [--schema-file FILE]
  flowdown notify-human --target-json '...' --message TEXT [--urgency urgent|normal|low] [--reason TEXT]
  flowdown operator-notify --message TEXT [--urgency urgent|normal|low] [--reason TEXT]
  flowdown operator-ask --message TEXT [--urgency urgent|normal|low] [--reason TEXT]
  flowdown asks-list [--owner-run-id ID] [--status STATE]
  flowdown await --match-json '{"kind":"correlation","id":"cor_..."}' [--timeout-ms MS]
  flowdown touch  <correlationId>
  flowdown extend <correlationId> --add-ms MS
  flowdown state-get <key>
  flowdown state-set <key> --value-json '...'
  flowdown state-delete <key>
  flowdown contacts-find [--list-id ID] [--kind ...] [--query TEXT] [--compact]
  flowdown contacts-get <id>
  flowdown contacts-primary [--list-id ID] [--kind operator]
  flowdown contacts-find-by-address --channel CH --address ADDR [--account ACC]

Environment:
  FLOWDOWN_RUNTIME_ENDPOINT   Local bridge or runtime HTTP endpoint
  FLOWDOWN_CAPABILITY_GRANT   Short-lived run grant
  PLAYER_ONE_RUN_ID                 Current run id
  PLAYER_ONE_RUN_TOKEN              Current run token
`);
}

class CliError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  const exitCode = err instanceof CliError ? err.exitCode : EXIT_RUNTIME_FAILURE;
  process.stderr.write(`${err.message}\n`);
  process.exitCode = exitCode;
});
