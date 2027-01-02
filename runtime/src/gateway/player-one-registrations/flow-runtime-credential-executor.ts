import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { deleteGateIfIdle, GateQueueFullError, GateSkippedError, getGate } from "../../infra/request-gate.js";
import { setFlowRuntimeCredentialExecutor, type FlowRuntimeCredentialExecutorInput } from "./flowRuntimeGateway.js";

const DEFAULT_PLAYER_ONE_VAULT_PATH = "/usr/local/bin/player-one-vault";
const DEFAULT_DATA_SOCKET_PATH = "/run/player-one-vault/data.sock";
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_HEADERS = 64;
const MAX_HEADER_VALUE_BYTES = 8 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_URL_BYTES = 8 * 1024;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const HELPER_GRACE_MS = 5_000;
const MAX_CONCURRENT_REQUESTS = 64;
const MAX_QUEUE_WAIT_MS = 120_000;
const MAX_QUEUE_DEPTH = 64;

const SAFE_BROKER_MESSAGES = new Set([
  "the HTTP destination is not allowed",
  "the HTTP destination address is not allowed",
  "the HTTP destination could not be resolved",
  "the HTTP method is not allowed",
  "the HTTP request body exceeds its limit",
  "the HTTP request contains a broker-owned header",
  "the HTTP request timeout is invalid",
  "the HTTP URL is invalid",
  "the HTTP URL path is not allowed",
  "the upstream HTTP request failed",
  "the upstream HTTP response exceeds its limit",
  "the upstream redirect is not allowed",
]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const BROKER_OWNED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

type SpawnProcess = typeof spawn;

type FlowCredentialExecutorDependencies = {
  spawnProcess?: SpawnProcess;
  playerOneVaultPath?: string;
  dataSocketPath?: string;
  /** Test seam for the gateway's own uid. */
  currentUid?: () => number | undefined;
};

type PreparedRequest = {
  method: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
  body?: Buffer;
  timeoutMs: number;
};

type ResponseMetadata = {
  statusCode: number;
  headers?: Array<{ name: string; value: string }>;
  bodyBytes: number;
};

class SafeFlowCredentialError extends Error {}

function requiredConcurrency(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENT_REQUESTS) {
    throw new Error("Flowdown credential concurrency is invalid");
  }
  return value;
}

function safeHelperFailure(value: Buffer): SafeFlowCredentialError {
  const message = value.toString("utf8").trim();
  if (message === "vault use session limit has been reached") {
    return new SafeFlowCredentialError("Flowdown credential request exceeded its approved Vault request or rate limit");
  }
  if (message === "the vault use session has expired" || message === "vault use session has expired") {
    return new SafeFlowCredentialError("Flowdown credential session has expired");
  }
  if (message === "vault use session is invalid or revoked") {
    return new SafeFlowCredentialError("Flowdown credential session is invalid, expired or revoked");
  }
  if (SAFE_BROKER_MESSAGES.has(message)) {
    return new SafeFlowCredentialError(`Flowdown credential request was denied: ${message}`);
  }
  return new SafeFlowCredentialError("Flowdown credential request failed in the vault helper");
}

/**
 * The session was registered for the gateway's own uid, and the helper runs
 * as the gateway, so the identity on the request must name that uid: the
 * broker serves the data socket only to a peer whose uid matches.
 */
function requiredRuntimeUid(runtimeIdentity: string, currentUid: number | undefined): number {
  const match = /^uid:([0-9]+)$/u.exec(runtimeIdentity);
  const uid = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(uid) || uid < 1 || currentUid === undefined || uid !== currentUid) {
    throw new Error("Flowdown credential runtime identity is invalid");
  }
  return uid;
}

function requiredRequest(value: Record<string, unknown>): PreparedRequest {
  const method = typeof value.method === "string" && value.method.trim() ? value.method.trim().toUpperCase() : "GET";
  if (!/^[A-Z]{1,16}$/u.test(method)) {
    throw new Error("Flowdown credential HTTP method is invalid");
  }

  const rawUrl = typeof value.url === "string" ? value.url.trim() : "";
  if (!rawUrl || Buffer.byteLength(rawUrl, "utf8") > MAX_URL_BYTES) {
    throw new Error("Flowdown credential URL is invalid");
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error("Flowdown credential URL is invalid");
  }
  if (
    (target.protocol !== "https:" && target.protocol !== "http:") ||
    target.username ||
    target.password ||
    target.hash
  ) {
    throw new Error("Flowdown credential URL is invalid");
  }

  const timeoutMs = value.timeoutMs == null ? DEFAULT_TIMEOUT_MS : Number(value.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("Flowdown credential timeout is invalid");
  }

  const headers = requiredHeaders(value.headers);
  const body = serialiseBody(value.body, headers);
  return { method, url: target.toString(), headers, body, timeoutMs };
}

function requiredHeaders(value: unknown): Array<{ name: string; value: string }> {
  if (value == null) {
    return [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Flowdown credential HTTP headers are invalid");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_HEADERS) {
    throw new Error("Flowdown credential HTTP headers are invalid");
  }
  let totalBytes = 0;
  const seen = new Set<string>();
  const headers: Array<{ name: string; value: string }> = [];
  for (const [name, headerValue] of entries) {
    const lowerName = name.toLowerCase();
    if (
      !HEADER_NAME.test(name) ||
      seen.has(lowerName) ||
      BROKER_OWNED_HEADERS.has(lowerName) ||
      typeof headerValue !== "string" ||
      /[\r\n]/u.test(headerValue)
    ) {
      throw new Error("Flowdown credential HTTP headers are invalid");
    }
    const valueBytes = Buffer.byteLength(headerValue, "utf8");
    totalBytes += Buffer.byteLength(name, "utf8") + valueBytes;
    if (valueBytes > MAX_HEADER_VALUE_BYTES || totalBytes > MAX_HEADER_BYTES) {
      throw new Error("Flowdown credential HTTP headers are invalid");
    }
    seen.add(lowerName);
    headers.push({ name, value: headerValue });
  }
  return headers;
}

function serialiseBody(value: unknown, headers: Array<{ name: string; value: string }>): Buffer | undefined {
  if (value === undefined) {
    return undefined;
  }
  let body: Buffer;
  if (typeof value === "string") {
    body = Buffer.from(value, "utf8");
  } else {
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(value);
    } catch {
      throw new Error("Flowdown credential HTTP body is not serialisable");
    }
    if (encoded === undefined) {
      throw new Error("Flowdown credential HTTP body is not serialisable");
    }
    body = Buffer.from(encoded, "utf8");
    if (!headers.some((entry) => entry.name.toLowerCase() === "content-type")) {
      headers.push({ name: "Content-Type", value: "application/json" });
    }
  }
  if (body.byteLength > MAX_REQUEST_BYTES) {
    body.fill(0);
    throw new Error("Flowdown credential HTTP body is too large");
  }
  return body;
}

function appendBounded(chunks: Buffer[], chunk: Buffer, currentBytes: number, maxBytes: number): number {
  const nextBytes = currentBytes + chunk.byteLength;
  if (nextBytes > maxBytes) {
    throw new Error("isolated helper output exceeded its limit");
  }
  chunks.push(Buffer.from(chunk));
  return nextBytes;
}

function writePipe(stream: Writable, value?: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(value, resolve);
  });
}

function parseMetadata(value: Buffer, bodyBytes: number): ResponseMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.toString("utf8"));
  } catch {
    throw new Error("Flowdown credential helper returned invalid metadata");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Flowdown credential helper returned invalid metadata");
  }
  const metadata = parsed as Partial<ResponseMetadata>;
  if (
    !Number.isInteger(metadata.statusCode) ||
    Number(metadata.statusCode) < 100 ||
    Number(metadata.statusCode) > 599 ||
    !Number.isSafeInteger(metadata.bodyBytes) ||
    metadata.bodyBytes !== bodyBytes
  ) {
    throw new Error("Flowdown credential helper returned invalid metadata");
  }
  const headers = requiredResponseHeaders(metadata.headers);
  return {
    statusCode: Number(metadata.statusCode),
    bodyBytes: metadata.bodyBytes,
    ...(headers.length > 0 ? { headers } : {}),
  };
}

function requiredResponseHeaders(value: unknown): Array<{ name: string; value: string }> {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_HEADERS) {
    throw new Error("Flowdown credential helper returned invalid metadata");
  }
  let totalBytes = 0;
  const result: Array<{ name: string; value: string }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Flowdown credential helper returned invalid metadata");
    }
    const { name, value: headerValue } = entry as { name?: unknown; value?: unknown };
    if (
      typeof name !== "string" ||
      !HEADER_NAME.test(name) ||
      typeof headerValue !== "string" ||
      /[\r\n]/u.test(headerValue)
    ) {
      throw new Error("Flowdown credential helper returned invalid metadata");
    }
    totalBytes += Buffer.byteLength(name, "utf8") + Buffer.byteLength(headerValue, "utf8");
    if (totalBytes > MAX_HEADER_BYTES) {
      throw new Error("Flowdown credential helper returned invalid metadata");
    }
    result.push({ name, value: headerValue });
  }
  return result;
}

async function executeFlowRuntimeCredentialRequestNow(
  input: FlowRuntimeCredentialExecutorInput,
  dependencies: FlowCredentialExecutorDependencies = {},
): Promise<{ statusCode: number; headers: Array<{ name: string; value: string }>; text: string }> {
  requiredRuntimeUid(input.runtimeIdentity, (dependencies.currentUid ?? (() => process.getuid?.()))());
  const request = requiredRequest(input.request);
  const capability = Buffer.from(input.capability, "utf8");
  if (capability.byteLength < 16 || capability.byteLength > 16 * 1024) {
    capability.fill(0);
    request.body?.fill(0);
    throw new Error("Flowdown credential capability is invalid");
  }

  // The helper is spawned by the gateway as itself; the capability reaches it
  // on inherited fd 3 and never through argv or the environment.
  const args = [
    "helper",
    "request",
    "--data-socket",
    dependencies.dataSocketPath ?? DEFAULT_DATA_SOCKET_PATH,
    "--capability-fd",
    "3",
    "--body-fd",
    request.body ? "0" : "-1",
    "--metadata-fd",
    "2",
    "--method",
    request.method,
    "--url",
    request.url,
    "--timeout",
    `${request.timeoutMs}ms`,
  ];
  for (const header of request.headers) {
    args.push("--header", `${header.name}: ${header.value}`);
  }

  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const child = spawnProcess(dependencies.playerOneVaultPath ?? DEFAULT_PLAYER_ONE_VAULT_PATH, args, {
    shell: false,
    windowsHide: true,
    env: {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const capabilityPipe = child.stdio[3] as Writable | null;
  if (!child.stdin || !child.stdout || !child.stderr || !capabilityPipe) {
    child.kill("SIGKILL");
    capability.fill(0);
    request.body?.fill(0);
    throw new Error("Flowdown credential helper could not start securely");
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputError: Error | undefined;
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      stdoutBytes = appendBounded(stdoutChunks, chunk, stdoutBytes, MAX_RESPONSE_BYTES);
    } catch (error) {
      outputError = error as Error;
      child.kill("SIGKILL");
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    try {
      stderrBytes = appendBounded(stderrChunks, chunk, stderrBytes, MAX_METADATA_BYTES);
    } catch (error) {
      outputError = error as Error;
      child.kill("SIGKILL");
    }
  });

  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), request.timeoutMs + HELPER_GRACE_MS);
  timer.unref?.();

  try {
    await Promise.all([writePipe(child.stdin, request.body), writePipe(capabilityPipe, capability)]);
    const result = await completion;
    if (outputError) {
      throw outputError;
    }
    if (result.code !== 0 || result.signal) {
      throw safeHelperFailure(Buffer.concat(stderrChunks, stderrBytes));
    }
    const body = Buffer.concat(stdoutChunks, stdoutBytes);
    const metadataBytes = Buffer.concat(stderrChunks, stderrBytes);
    try {
      const metadata = parseMetadata(metadataBytes, body.byteLength);
      return {
        statusCode: metadata.statusCode,
        headers: metadata.headers ?? [],
        text: body.toString("utf8"),
      };
    } finally {
      body.fill(0);
      metadataBytes.fill(0);
    }
  } catch (error) {
    child.kill("SIGKILL");
    if (error instanceof SafeFlowCredentialError) {
      throw error;
    }
    throw new Error("Flowdown credential request failed in the vault helper", { cause: error });
  } finally {
    clearTimeout(timer);
    capability.fill(0);
    request.body?.fill(0);
    for (const chunk of stdoutChunks) {
      chunk.fill(0);
    }
    for (const chunk of stderrChunks) {
      chunk.fill(0);
    }
  }
}

export async function executeFlowRuntimeCredentialRequest(
  input: FlowRuntimeCredentialExecutorInput,
  dependencies: FlowCredentialExecutorDependencies = {},
): Promise<{ statusCode: number; headers: Array<{ name: string; value: string }>; text: string }> {
  const width = requiredConcurrency(input.maxConcurrentRequests);
  const gateKey = `flow-credential:${input.sessionId}`;
  try {
    return await getGate(gateKey, width).run(
      { admitWithinMs: MAX_QUEUE_WAIT_MS, maxQueueDepth: MAX_QUEUE_DEPTH },
      async () => await executeFlowRuntimeCredentialRequestNow(input, dependencies),
    );
  } catch (error) {
    if (error instanceof GateQueueFullError) {
      throw new Error("Flowdown credential request queue is full", { cause: error });
    }
    if (error instanceof GateSkippedError) {
      throw new Error("Flowdown credential request waited too long for its approved queue", { cause: error });
    }
    throw error;
  } finally {
    deleteGateIfIdle(gateKey);
  }
}

export function installFlowRuntimeCredentialExecutor(): void {
  setFlowRuntimeCredentialExecutor(executeFlowRuntimeCredentialRequest);
}
