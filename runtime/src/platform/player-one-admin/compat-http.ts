import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import {
  createPlayerOneAdminClientFromEnv,
  PlayerOneAdminApiError,
  type PlayerOneAdminClient,
  type PlayerOneAdminFetch,
  type SiteEvent,
} from "./client.js";

const DEFAULT_INTERNAL_PORT = 8081;
const MAX_JSON_BYTES = 64 * 1024;

class HttpInputError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpInputError";
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

export function getCompatInternalPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = firstNonEmpty(env.PLAYER_ONE_COMPAT_INTERNAL_PORT, env.Sidecar__InternalPort);
  if (!raw) {
    return DEFAULT_INTERNAL_PORT;
  }
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : DEFAULT_INTERNAL_PORT;
}

export function getCompatInternalSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return firstNonEmpty(env.PLAYER_ONE_INTERNAL_SECRET, env.SIDECAR_INTERNAL_SECRET, env.Sidecar__InternalSecret);
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function sendEmpty(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, headers);
  res.end();
}

function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  contentType = "application/json; charset=utf-8",
): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

const PROBLEM_META: Record<number, { title: string; section: string }> = {
  400: { title: "Bad Request", section: "15.5.1" },
  413: { title: "Content Too Large", section: "15.5.14" },
  502: { title: "Bad Gateway", section: "15.6.3" },
};

function sendProblem(res: ServerResponse, status: number, detail: string): void {
  const meta = PROBLEM_META[status] ?? { title: "Error", section: "15" };
  sendJson(
    res,
    status,
    {
      type: `https://tools.ietf.org/html/rfc9110#section-${meta.section}`,
      title: meta.title,
      status,
      detail,
    },
    "application/problem+json; charset=utf-8",
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string") {
    const parsed = Number(contentLength);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new HttpInputError(400, "Invalid Content-Length header.");
    }
    if (parsed > maxBytes) {
      req.resume();
      throw new HttpInputError(413, `JSON body exceeds ${maxBytes} bytes.`);
    }
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      callback();
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        finish(() => reject(new HttpInputError(413, `JSON body exceeds ${maxBytes} bytes.`)));
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => finish(() => resolve(Buffer.concat(chunks))));
    req.on("error", (error) => finish(() => reject(error)));
  });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, MAX_JSON_BYTES);
  if (raw.length === 0) {
    throw new HttpInputError(400, "A JSON request body is required.");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpInputError(400, "The JSON request body is invalid.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpInputError(400, "The JSON request body must be an object.");
  }
  return value as Record<string, unknown>;
}

function property(object: Record<string, unknown>, name: string): unknown {
  const direct = object[name];
  if (direct !== undefined) {
    return direct;
  }
  const key = Object.keys(object).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : object[key];
}

function integerProperty(object: Record<string, unknown>, name: string): number {
  const value = property(object, name);
  if (typeof value !== "number" || !Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647) {
    throw new HttpInputError(400, `${name} must be a 32-bit integer.`);
  }
  return value;
}

function stringProperty(object: Record<string, unknown>, name: string): string {
  const value = property(object, name);
  if (typeof value !== "string") {
    throw new HttpInputError(400, `${name} must be a string.`);
  }
  return value;
}

function booleanProperty(object: Record<string, unknown>, name: string): boolean {
  const value = property(object, name);
  if (typeof value !== "boolean") {
    throw new HttpInputError(400, `${name} must be a boolean.`);
  }
  return value;
}

function eventsProperty(object: Record<string, unknown>): SiteEvent[] {
  const value = property(object, "events");
  if (!Array.isArray(value)) {
    throw new HttpInputError(400, "events must be an array.");
  }
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpInputError(400, `events[${index}] must be an object.`);
    }
    const record = item as Record<string, unknown>;
    const type = stringProperty(record, "type");
    const message = stringProperty(record, "message");
    const timestamp = property(record, "timestamp");
    if (timestamp !== undefined && timestamp !== null && typeof timestamp !== "string") {
      throw new HttpInputError(400, `events[${index}].timestamp must be a string or null.`);
    }
    return {
      type,
      message,
      ...(timestamp === undefined ? {} : { timestamp: timestamp }),
    };
  });
}

function safeDecodePathSegment(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new HttpInputError(400, "The route contains invalid URI encoding.");
  }
  if (!decoded || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
    throw new HttpInputError(400, "The route contains an invalid path segment.");
  }
  return decoded;
}

function parsePathPort(raw: string): number | undefined {
  if (!/^-?\d+$/.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647 ? value : undefined;
}

function isGuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  sendEmpty(res, 405, { Allow: allow });
}

async function sendReadResult<T>(res: ServerResponse, operation: () => Promise<T>): Promise<void> {
  try {
    sendJson(res, 200, await operation());
  } catch (error) {
    sendProblem(res, 502, errorMessage(error));
  }
}

async function sendMutationResult<T>(
  res: ServerResponse,
  operation: () => Promise<T>,
  success: (result: T) => unknown = (result) => result,
): Promise<void> {
  try {
    sendJson(res, 200, success(await operation()));
  } catch (error) {
    if (error instanceof PlayerOneAdminApiError) {
      sendJson(res, 400, { error: error.message });
      return;
    }
    sendProblem(res, 502, errorMessage(error));
  }
}

export interface PlayerOneAdminCompatibilityHandlerOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: PlayerOneAdminFetch;
}

export function createPlayerOneAdminCompatibilityHandler(
  options: PlayerOneAdminCompatibilityHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const env = options.env ?? process.env;
  const expectedPort = getCompatInternalPort(env);
  const expectedSecret = getCompatInternalSecret(env); // secret-scan-ok: runtime environment lookup
  const client = createPlayerOneAdminClientFromEnv(env, options.fetchImpl);

  const requireClient = (): PlayerOneAdminClient => {
    if (!client) {
      throw new Error("Player One Admin API is not configured.");
    }
    return client;
  };

  return async (req, res) => {
    if (req.socket?.localPort !== expectedPort) {
      sendEmpty(res, 404);
      return;
    }

    const header = req.headers["x-internal-secret"];
    const suppliedSecret = Array.isArray(header) ? header[0] : header; // secret-scan-ok: request header
    if (!expectedSecret || typeof suppliedSecret !== "string" || !constantTimeEqual(suppliedSecret, expectedSecret)) {
      sendEmpty(res, 401);
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";
    } catch {
      sendEmpty(res, 404);
      return;
    }
    const method = req.method?.toUpperCase() ?? "";

    try {
      if (pathname === "/internal/sites/config") {
        if (method !== "GET") {
          return methodNotAllowed(res, "GET");
        }
        await sendReadResult(res, () => requireClient().getConfig());
        return;
      }

      if (pathname === "/internal/sites/bindings") {
        if (method !== "GET") {
          return methodNotAllowed(res, "GET");
        }
        await sendReadResult(res, () => requireClient().getBindings());
        return;
      }

      if (pathname === "/internal/sites") {
        if (method !== "POST") {
          return methodNotAllowed(res, "POST");
        }
        const port = integerProperty(await readJsonObject(req), "port");
        await sendMutationResult(res, () => requireClient().createSite(port));
        return;
      }

      const stopMatch = pathname.match(/^\/internal\/sites\/([^/]+)\/stop$/);
      if (stopMatch) {
        if (method !== "POST") {
          return methodNotAllowed(res, "POST");
        }
        const port = parsePathPort(stopMatch[1] ?? "");
        if (port === undefined) {
          sendEmpty(res, 404);
          return;
        }
        await sendMutationResult(
          res,
          () => requireClient().stopSite(port),
          () => ({ message: "Site stopped" }),
        );
        return;
      }

      if (pathname === "/internal/sites/events") {
        if (method !== "POST") {
          return methodNotAllowed(res, "POST");
        }
        const events = eventsProperty(await readJsonObject(req));
        try {
          await requireClient().postEvents(events);
        } catch (error) {
          if (!(error instanceof PlayerOneAdminApiError)) {
            throw error;
          }
        }
        sendJson(res, 200, { received: events.length });
        return;
      }

      if (pathname === "/internal/domains") {
        if (method === "GET") {
          await sendReadResult(res, () => requireClient().getDomains());
          return;
        }
        if (method === "POST") {
          const domain = stringProperty(await readJsonObject(req), "domain");
          await sendMutationResult(res, () => requireClient().addDomain(domain));
          return;
        }
        return methodNotAllowed(res, "GET, POST");
      }

      const verifyDomainMatch = pathname.match(/^\/internal\/domains\/([^/]+)\/verify$/);
      if (verifyDomainMatch) {
        if (method !== "POST") {
          return methodNotAllowed(res, "POST");
        }
        const domain = safeDecodePathSegment(verifyDomainMatch[1] ?? "");
        await sendMutationResult(res, () => requireClient().verifyDomain(domain));
        return;
      }

      const deleteDomainMatch = pathname.match(/^\/internal\/domains\/([^/]+)$/);
      if (deleteDomainMatch) {
        if (method !== "DELETE") {
          return methodNotAllowed(res, "DELETE");
        }
        const domain = safeDecodePathSegment(deleteDomainMatch[1] ?? "");
        await sendMutationResult(
          res,
          () => requireClient().deleteDomain(domain),
          () => ({ message: "Domain deleted" }),
        );
        return;
      }

      if (pathname === "/internal/bindings") {
        if (method !== "POST") {
          return methodNotAllowed(res, "POST");
        }
        const body = await readJsonObject(req);
        const port = integerProperty(body, "port");
        const domain = stringProperty(body, "domain");
        await sendMutationResult(res, () => requireClient().createBinding(port, domain));
        return;
      }

      const bindingMatch = pathname.match(/^\/internal\/bindings\/([^/]+)$/);
      if (bindingMatch) {
        const bindingId = bindingMatch[1] ?? "";
        if (!isGuid(bindingId)) {
          sendEmpty(res, 404);
          return;
        }
        if (method === "PUT") {
          const isActive = booleanProperty(await readJsonObject(req), "isActive");
          await sendMutationResult(res, () => requireClient().updateBinding(bindingId, isActive));
          return;
        }
        if (method === "DELETE") {
          await sendMutationResult(
            res,
            () => requireClient().deleteBinding(bindingId),
            () => ({ message: "Binding deleted" }),
          );
          return;
        }
        return methodNotAllowed(res, "PUT, DELETE");
      }

      sendEmpty(res, 404);
    } catch (error) {
      if (error instanceof HttpInputError) {
        sendProblem(res, error.status, error.message);
        return;
      }
      sendProblem(res, 502, errorMessage(error));
    }
  };
}

export function registerPlayerOneAdminCompatibilityRoute(
  api: Pick<PlayerOnePluginApi, "registerHttpRoute">,
  options: PlayerOneAdminCompatibilityHandlerOptions = {},
): void {
  api.registerHttpRoute({
    path: "/internal",
    handler: createPlayerOneAdminCompatibilityHandler(options),
    auth: "plugin",
    match: "prefix",
  });
}
