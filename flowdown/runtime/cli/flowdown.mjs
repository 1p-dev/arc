#!/usr/bin/env node
import fs from "node:fs";

const EXIT_INVALID_INPUT = 2;
const EXIT_RUNTIME_FAILURE = 3;
const EXIT_AGENT_TIMEOUT = 4;
const EXIT_SCHEMA_FAILED = 5;
const EXIT_STOP_REQUESTED = 6;
const DEFAULT_TIMEOUT_MS = 30_000;

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return 0;
  }

  const transport = createTransport();
  let payload;
  switch (command) {
    case "rpc":
      payload = await cmdRpc(args, transport);
      break;
    case "log":
      payload = await cmdLog(args, transport);
      break;
    case "status":
      payload = await cmdStatus(args, transport);
      break;
    case "progress":
      payload = await cmdProgress(args, transport);
      break;
    case "event":
      payload = await cmdEvent(args, transport);
      break;
    case "call-agent":
      payload = await cmdCallAgent(args, transport);
      break;
    case "result":
      payload = await cmdResult(args, transport);
      break;
    case "heartbeat":
      payload = await callRuntime(transport, "flow.runtime.heartbeat", {});
      break;
    default:
      throw new CliError(`unknown command: ${command}`, EXIT_INVALID_INPUT);
  }

  writeJson(payload);
  return exitCodeForPayload(payload);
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
  });
  const prompt = parsed.values.prompt ?? readTextFileValue(parsed.values["prompt-file"], "prompt-file");
  const schema = readSchema(parsed);
  const metadata = readOptionalJson(parsed, "metadata");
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
  });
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

async function callRuntime(transport, method, params) {
  const response = await transport.request(method, withRunContext(params));
  return unwrapGatewayResponse(response, method);
}

function createTransport() {
  const endpoint = process.env.FLOWDOWN_RUNTIME_ENDPOINT || process.env.EASY_GATEWAY_URL;
  if (!endpoint) {
    throw new CliError("FLOWDOWN_RUNTIME_ENDPOINT or EASY_GATEWAY_URL is required", EXIT_RUNTIME_FAILURE);
  }
  if (/^https?:\/\//i.test(endpoint)) {
    return new HttpJsonTransport({
      endpoint,
      grant: process.env.FLOWDOWN_CAPABILITY_GRANT || process.env.FLOWDOWN_PROVIDER_GRANT,
      token: process.env.EASY_GATEWAY_TOKEN || process.env.EASY_RUN_TOKEN,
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
        throw new CliError(`runtime HTTP ${response.status}: ${JSON.stringify(body)}`, EXIT_RUNTIME_FAILURE);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

function withRunContext(params) {
  return {
    ...params,
    runId: params.runId ?? process.env.EASY_RUN_ID,
    runToken: params.runToken ?? process.env.EASY_RUN_TOKEN,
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
  };
  const flags = new Set(spec.flags ?? []);
  const values = new Set(spec.values ?? []);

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
  flowdown log [--level info] <message> [--data-json JSON]
  flowdown status <message> [--data-json JSON]
  flowdown progress --completed N [--total N] [--label TEXT]
  flowdown event <type> [--payload-json JSON]
  flowdown call-agent --prompt-file FILE [--agent ID] [--schema-file FILE] [--timeout MS]
  flowdown result <result.json>
  flowdown heartbeat

Environment:
  FLOWDOWN_RUNTIME_ENDPOINT   Local bridge or runtime HTTP endpoint
  FLOWDOWN_CAPABILITY_GRANT   Short-lived run grant
  EASY_RUN_ID                 Current run id
  EASY_RUN_TOKEN              Current run token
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
