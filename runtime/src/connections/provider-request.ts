import path from "node:path";
import { isMailApiHostAndPath, isMailConnectionCapability, wrapExternalContent } from "../security/external-content.js";
import type { VaultHttpUsePolicy } from "../vault/types.js";
import { tokenFreeLinkKeys, withoutTokenFreeLinks, type TokenFreeLinkRule } from "./answer-links.js";
import { ConnectionFailure } from "./failures.js";
import type { ConnectionGuardedFetchResult, ConnectionRequestInput, ConnectionRequestResult } from "./types.js";

/**
 * The gateway's own call to a provider's API under a connection: the common authenticated request.
 * It holds to what a Vault use binding for the same capability allows, the capability's one host,
 * its paths and methods, no redirects and no private network, and adds the token itself, so the
 * agent never holds it. It needs no command runtime, so it works where `exec` cannot carry Vault
 * authority, such as a gateway on a Mac.
 */

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_HEADERS = 16;
const REQUEST_TIMEOUT_MS = 30_000;

/** Headers the gateway sets or that would let a caller act as something else. */
const REFUSED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
]);

const TEXT_TYPE = /^(text\/|application\/(json|xml|[a-z.+-]*\+json|[a-z.+-]*\+xml|x-www-form-urlencoded))/iu;

/** The capability does not reach that: a path outside its part of the provider's API. */
function outsideCapability(message: string, adapter: string): never {
  throw new ConnectionFailure("missing_capability", message, adapter);
}

/** The call itself is wrong, which the agent fixes; nothing is missing from the connection. */
function invalid(message: string, adapter: string): never {
  throw new ConnectionFailure("invalid_request", message, adapter);
}

const ENCODED_PATH_TRAVERSAL = /%(?:2e|2f|5c)/iu;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function requestUrl(policy: VaultHttpUsePolicy, input: ConnectionRequestInput, strictPath = false): URL {
  const adapter = input.connectionRef.adapter;
  const rawPath = input.path.trim();
  if (
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    /[\s\\#?]/u.test(rawPath) ||
    rawPath.split("/").includes("..")
  ) {
    invalid(
      "The path must be a plain path on the provider's API that starts with a slash, such as /2/files/list_folder; a query goes in query.",
      adapter,
    );
  }
  if (
    strictPath &&
    (rawPath.includes("//") ||
      hasControlChar(rawPath) ||
      ENCODED_PATH_TRAVERSAL.test(rawPath) ||
      rawPath.split("/").includes(".") ||
      path.posix.normalize(rawPath) !== rawPath)
  ) {
    invalid(
      "The path must be a normalized plain path on the provider's API that starts with a slash, with no dot segments or encoded slashes; a query goes in query.",
      adapter,
    );
  }
  if (!policy.pathPrefixes.some((prefix) => rawPath.startsWith(prefix))) {
    outsideCapability(`That capability reaches only ${policy.pathPrefixes.join(", ")} on ${policy.host}.`, adapter);
  }
  const url = new URL(`https://${policy.host}${rawPath}`);
  if (url.hostname !== policy.host || url.pathname !== rawPath) {
    invalid("The path must stay on the provider's API.", adapter);
  }
  for (const [key, value] of Object.entries(input.query ?? {})) {
    url.searchParams.set(key, String(value));
  }
  return url;
}

function requestHeaders(input: ConnectionRequestInput): Headers {
  const headers = new Headers();
  const entries = Object.entries(input.headers ?? {});
  if (entries.length > MAX_HEADERS) {
    invalid(`At most ${MAX_HEADERS} headers.`, input.connectionRef.adapter);
  }
  for (const [name, value] of entries) {
    const key = name.trim().toLowerCase();
    if (!/^[a-z0-9-]{1,64}$/u.test(key) || REFUSED_HEADERS.has(key) || key.startsWith("proxy-")) {
      invalid(`The ${name} header is the gateway's to set, or not a header.`, input.connectionRef.adapter);
    }
    if (typeof value !== "string" || value.length > 4_096 || /[\r\n]/u.test(value)) {
      invalid(`The ${name} header's value is not allowed.`, input.connectionRef.adapter);
    }
    headers.set(key, value);
  }
  return headers;
}

async function readBounded(response: Response): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(), truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const read = await reader.read();
    if (read.done) {
      break;
    }
    const room = MAX_RESPONSE_BYTES - total;
    if (read.value.byteLength > room) {
      chunks.push(read.value.subarray(0, room));
      total += room;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(read.value);
    total += read.value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, truncated };
}

export async function providerRequest(input: {
  policy: VaultHttpUsePolicy;
  input: ConnectionRequestInput;
  token: () => Promise<string>;
  fetch: typeof globalThis.fetch;
  requestFetch?: (url: string, init: RequestInit, timeoutMs: number) => Promise<ConnectionGuardedFetchResult>;
  /** Enforce strict normalized paths (no `//`, `.`, control chars, or encoded `%2e`/`%2f`/`%5c`). */
  strictPath?: boolean;
  /** The API's keys whose values open content with no token, from the capability's spec. */
  tokenFreeLinks?: readonly TokenFreeLinkRule[];
}): Promise<ConnectionRequestResult> {
  const { policy } = input;
  const adapter = input.input.connectionRef.adapter;
  const method = input.input.method.trim().toUpperCase();
  if (!policy.methods.includes(method)) {
    invalid(`That capability takes ${policy.methods.join(", ")}.`, adapter);
  }
  const url = requestUrl(policy, input.input, Boolean(input.strictPath));
  const headers = requestHeaders(input.input);
  const body = input.input.body;
  if (body !== undefined && Buffer.byteLength(body) > Math.min(MAX_REQUEST_BYTES, policy.maxRequestBytes)) {
    invalid("The request body is too large for a direct request; use exec with connections use.", adapter);
  }
  if (body !== undefined && (method === "GET" || method === "HEAD")) {
    invalid(`A ${method} request takes no body.`, adapter);
  }
  const token = await input.token();
  headers.set("authorization", `Bearer ${token}`);
  let response: Response;
  let release: (() => Promise<void>) | undefined;
  try {
    if (input.requestFetch) {
      const guarded = await input.requestFetch(
        url.toString(),
        {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "error",
        },
        REQUEST_TIMEOUT_MS,
      );
      response = guarded.response;
      release = guarded.release;
    } else {
      response = await input.fetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      void response.body?.cancel();
      throw new Error("redirect_refused");
    }
  } catch {
    await release?.().catch(() => undefined);
    throw new Error(`${policy.host} could not be reached, or tried to redirect.`);
  }
  let read: { bytes: Uint8Array; truncated: boolean };
  try {
    read = await readBounded(response);
  } finally {
    await release?.().catch(() => undefined);
  }
  const { bytes } = read;
  let truncated = read.truncated;
  const contentType = response.headers.get("content-type") ?? undefined;
  const textual = !contentType || TEXT_TYPE.test(contentType);
  let text = textual ? new TextDecoder().decode(bytes) : undefined;
  // A provider that echoes the request back must not hand the agent the token.
  if (text?.includes(token)) {
    text = text.replaceAll(token, "[token]");
  }
  // Nor a link that opens a file with no token: from the agent it could go anywhere.
  let linksLeftOut = 0;
  let externalContentFenced = false;
  if (text !== undefined) {
    const kept = withoutTokenFreeLinks(text, tokenFreeLinkKeys(input.tokenFreeLinks ?? [], input.input.path));
    text = kept.text;
    linksLeftOut = kept.leftOut;
    truncated ||= kept.cut;
    // Mail API responses carry untrusted external email text (D-1211), including
    // custom-oauth connections pointed at Gmail or Microsoft Graph mail.
    const adapter = input.input.connectionRef.adapter;
    const capability = input.input.capability;
    if (isMailConnectionCapability(adapter, capability) || isMailApiHostAndPath(url.hostname, url.pathname)) {
      text = wrapExternalContent(text, {
        source: "email",
        sender: `${adapter}:${capability}`,
        includeWarning: true,
      });
      externalContentFenced = true;
    }
  }
  return {
    status: response.status,
    ...(contentType ? { contentType } : {}),
    ...(text === undefined ? {} : { body: text }),
    bytes: bytes.byteLength,
    truncated,
    ...(linksLeftOut > 0 ? { linksLeftOut } : {}),
    ...(externalContentFenced ? { externalContentFenced: true } : {}),
  };
}
