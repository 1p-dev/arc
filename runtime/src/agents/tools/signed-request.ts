/**
 * `signed_request`: plain HTTP to a destination the operator approved, signed
 * with this instance's identity inside the runtime.
 *
 * NARROW ON PURPOSE. The usual way an agent reaches such a service is a remote
 * MCP server bound to the destination (`agents/mcp-remote.ts`), where signing
 * is invisible. This tool is for the routes an MCP server does not cover, such
 * as Meme's owner API under `/v1/`. The agent names a destination by id and
 * gives a PATH, never a URL: the origin is the operator's, and every rule of
 * the destination (enabled, origin, path prefixes, profile) is checked by the
 * signing fetch on the request itself (`signed-requests/signed-fetch.ts`).
 *
 * WHAT THE AGENT NEVER SEES: the private key, the signature, the signature
 * input and the digest. The answer is the status, the content type and the
 * body as text, bounded.
 */

import { loadA2aInstanceIdentity, type A2aIdentityResult } from "../../a2a/identity.js";
import { loadConfig } from "../../config/config.js";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import type { LookupFn } from "../../infra/net/ssrf.js";
import { listSignedRequestDestinations, SignedRequestRefusedError } from "../../signed-requests/destinations.js";
import { createSignedDestinationFetch } from "../../signed-requests/signed-fetch.js";
import type { AnyAgentTool } from "./common.js";

export const SIGNED_REQUEST_TOOL_NAME = "signed_request";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const MAX_PATH_CHARS = 2048;
const MAX_BODY_CHARS = 1024 * 1024;
const MAX_HEADERS = 20;
/** The most response text handed back to the model. */
export const SIGNED_REQUEST_MAX_ANSWER_CHARS = 100_000;

type ToolAnswer = { content: Array<{ type: "text"; text: string }>; details?: Record<string, unknown> };

function answer(value: Record<string, unknown>): ToolAnswer {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], details: value };
}

function refusal(code: string, message: string): ToolAnswer {
  return answer({ status: "refused", code, message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Header names and values the tool will pass on, or a reason it will not. */
function readHeaders(raw: unknown): { ok: true; headers: Record<string, string> } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, headers: {} };
  }
  if (!isRecord(raw)) {
    return { ok: false, message: "headers must be an object of header names to string values" };
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) {
    return { ok: false, message: `at most ${MAX_HEADERS} headers` };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (
      typeof value !== "string" ||
      !/^[A-Za-z0-9-]{1,64}$/.test(name) ||
      ["\r", "\n", "\0"].some((character) => value.includes(character))
    ) {
      return {
        ok: false,
        message: `header ${JSON.stringify(name.slice(0, 64))} is not a plain header with a string value`,
      };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

/** Test seams only; production reads the live config and identity and the real network. */
export type SignedRequestToolDeps = {
  loadConfig?: () => PlayerOneConfig;
  loadIdentity?: () => A2aIdentityResult;
  fetchImpl?: typeof fetch;
  lookupFn?: LookupFn;
};

function listAnswer(deps: Required<Pick<SignedRequestToolDeps, "loadConfig" | "loadIdentity">>): ToolAnswer {
  const destinations = Object.entries(listSignedRequestDestinations(deps.loadConfig())).map(([id, destination]) => ({
    id,
    label: destination.label,
    origin: destination.origin,
    pathPrefixes: destination.pathPrefixes,
    enabled: destination.enabled === true,
  }));
  const identity = deps.loadIdentity();
  return answer({
    status: "ok",
    destinations,
    // Public, and what a service needs to link this instance to an account.
    instance: identity.ok
      ? { keyId: identity.identity.keyId, publicKey: identity.identity.publicKey }
      : { unavailable: true },
  });
}

export function createSignedRequestTool(deps: SignedRequestToolDeps = {}): AnyAgentTool {
  const readConfig = deps.loadConfig ?? loadConfig;
  const readIdentity = deps.loadIdentity ?? (() => loadA2aInstanceIdentity());
  return {
    name: SIGNED_REQUEST_TOOL_NAME,
    label: "Signed Request",
    ownerOnly: true,
    description:
      "Send an HTTP request, signed with this Player One instance's identity, to a service the operator approved as a signed-request destination. " +
      "`list` shows the destinations and this instance's public key id. `send` takes a destination id, a method and a PATH under one of its allowed prefixes (never a full URL), with optional headers and a body, and returns the status and the response body. " +
      "Signing happens inside Player One: you never handle a key, a signature or an auth header, and any you pass is dropped. " +
      "A destination that is not configured or not enabled, or a path outside its prefixes, is refused and nothing is sent. Only the operator adds or changes destinations. " +
      "Prefer an MCP server the operator bound to the destination when it offers the tool you need.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "send"], description: "What to do." },
        destination: { type: "string", description: "send: the destination id from `list`." },
        method: { type: "string", enum: [...METHODS], description: "send: the HTTP method." },
        path: {
          type: "string",
          description: "send: the path and optional query, starting with /, under one of the destination's prefixes.",
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "send: extra request headers. Content-Type defaults to application/json.",
        },
        body: { type: "string", description: "send: the request body, sent exactly as given." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    execute: async (_toolCallId, input) => {
      const args = isRecord(input) ? input : {};
      if (args.action === "list") {
        return listAnswer({ loadConfig: readConfig, loadIdentity: readIdentity });
      }
      if (args.action !== "send") {
        return refusal("invalid_action", "action must be list or send");
      }
      const destinationId = typeof args.destination === "string" ? args.destination : "";
      const method = typeof args.method === "string" ? args.method.toUpperCase() : "";
      const path = typeof args.path === "string" ? args.path : "";
      if (!destinationId) {
        return refusal("missing_destination", "send needs a destination id from list");
      }
      if (!(METHODS as readonly string[]).includes(method)) {
        return refusal("invalid_method", `method must be one of ${METHODS.join(", ")}`);
      }
      if (!path.startsWith("/") || path.startsWith("//") || path.length > MAX_PATH_CHARS || /[\s\\#]/.test(path)) {
        return refusal("invalid_path", "path must start with a single /, with no spaces, backslashes or fragment");
      }
      const headers = readHeaders(args.headers);
      if (!headers.ok) {
        return refusal("invalid_headers", headers.message);
      }
      const body = typeof args.body === "string" ? args.body : undefined;
      if (body !== undefined && (method === "GET" || body.length > MAX_BODY_CHARS)) {
        return refusal("invalid_body", method === "GET" ? "a GET carries no body" : "the body is too large");
      }
      const destinations = listSignedRequestDestinations(readConfig());
      const destination = Object.hasOwn(destinations, destinationId) ? destinations[destinationId] : undefined;
      if (!destination) {
        return refusal("unknown_destination", "No signed-request destination has that id. Use list.");
      }
      // The URL is built from the operator's origin and the agent's path, and
      // the signing fetch checks it again in full before anything is signed.
      let url: string;
      try {
        url = new URL(path, destination.origin).toString();
      } catch {
        return refusal("invalid_path", "the path does not form a valid URL");
      }
      const signedFetch = createSignedDestinationFetch({
        destinationId,
        via: "tool",
        loadConfig: readConfig,
        loadIdentity: readIdentity,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.lookupFn ? { lookupFn: deps.lookupFn } : {}),
      });
      let response: Response;
      try {
        response = await signedFetch(url, {
          method,
          headers: headers.headers,
          ...(body !== undefined ? { body } : {}),
        });
      } catch (error) {
        if (error instanceof SignedRequestRefusedError) {
          return refusal(error.reason, error.message);
        }
        return answer({
          status: "failed",
          message: "The request did not complete.",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        return answer({
          status: "failed",
          httpStatus: response.status,
          message: "The response body could not be read in full.",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      const truncated = text.length > SIGNED_REQUEST_MAX_ANSWER_CHARS;
      return answer({
        status: "ok",
        httpStatus: response.status,
        contentType: response.headers.get("content-type") ?? null,
        body: truncated ? text.slice(0, SIGNED_REQUEST_MAX_ANSWER_CHARS) : text,
        ...(truncated ? { truncated: true } : {}),
      });
    },
  } as AnyAgentTool;
}
