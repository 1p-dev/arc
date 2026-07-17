import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import {
  setFlowRuntimeCredentialExecutor,
  type FlowRuntimeCredentialExecutorInput,
} from "./flowRuntimeGateway.js";

const RUNTIME_UID_MIN = 22_000;
const RUNTIME_UID_MAX = 29_999;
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
  sudoPath?: string;
  runtimePrincipalPath?: string;
  dataSocketPath?: string;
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

function requiredRuntimeUid(runtimeIdentity: string): number {
  const match = /^uid:([0-9]+)$/u.exec(runtimeIdentity);
  const uid = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(uid) || uid < RUNTIME_UID_MIN || uid > RUNTIME_UID_MAX) {
    throw new Error("Flowdown credential runtime identity is invalid");
  }
  return uid;
}

function requiredRequest(value: Record<string, unknown>): PreparedRequest {
  const method =
    typeof value.method === "string" && value.method.trim()
      ? value.method.trim().toUpperCase()
      : "GET";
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
  if (value == null) return [];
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

function serialiseBody(
  value: unknown,
  headers: Array<{ name: string; value: string }>,
): Buffer | undefined {
  if (value === undefined) return undefined;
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

function appendBounded(
  chunks: Buffer[],
  chunk: Buffer,
  currentBytes: number,
  maxBytes: number,
): number {
  const nextBytes = currentBytes + chunk.byteLength;
  if (nextBytes > maxBytes) throw new Error("isolated helper output exceeded its limit");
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
    bodyBytes: Number(metadata.bodyBytes),
    ...(headers.length > 0 ? { headers } : {}),
  };
}

function requiredResponseHeaders(value: unknown): Array<{ name: string; value: string }> {
  if (value == null) return [];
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

export async function executeFlowRuntimeCredentialRequest(
  input: FlowRuntimeCredentialExecutorInput,
  dependencies: FlowCredentialExecutorDependencies = {},
): Promise<{ statusCode: number; headers: Array<{ name: string; value: string }>; text: string }> {
  const uid = requiredRuntimeUid(input.runtimeIdentity);
  const request = requiredRequest(input.request);
  const capability = Buffer.from(input.capability, "utf8");
  if (capability.byteLength < 16 || capability.byteLength > 16 * 1024) {
    capability.fill(0);
    request.body?.fill(0);
    throw new Error("Flowdown credential capability is invalid");
  }

  const args = [
    "-n",
    "-C",
    "4",
    "--",
    dependencies.runtimePrincipalPath ?? "/usr/local/bin/runtime-principal",
    "exec-helper",
    "--uid",
    String(uid),
    "--",
    "helper",
    "request",
    "--data-socket",
    dependencies.dataSocketPath ?? "/run/easy-vault/data.sock",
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
  for (const header of request.headers) args.push("--header", `${header.name}: ${header.value}`);

  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const child = spawnProcess(dependencies.sudoPath ?? "/usr/bin/sudo", args, {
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

  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), request.timeoutMs + HELPER_GRACE_MS);
  timer.unref?.();

  try {
    await Promise.all([writePipe(child.stdin, request.body), writePipe(capabilityPipe, capability)]);
    const result = await completion;
    if (outputError) throw outputError;
    if (result.code !== 0 || result.signal) {
      throw new Error("Flowdown credential request failed in the isolated vault helper");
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
  } catch {
    child.kill("SIGKILL");
    throw new Error("Flowdown credential request failed in the isolated vault helper");
  } finally {
    clearTimeout(timer);
    capability.fill(0);
    request.body?.fill(0);
    for (const chunk of stdoutChunks) chunk.fill(0);
    for (const chunk of stderrChunks) chunk.fill(0);
  }
}

export function installFlowRuntimeCredentialExecutor(): void {
  setFlowRuntimeCredentialExecutor(executeFlowRuntimeCredentialRequest);
}
