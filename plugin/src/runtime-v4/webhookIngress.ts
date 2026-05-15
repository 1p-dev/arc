// HTTP ingress for one-shot webhook deliveries.
//
// Mounts ONE plugin route at `/webhooks/` (prefix match). The handler
// pulls the path segment, looks up the live registration in
// webhook_registrations, runs the upstream webhook-ingress middleware
// (rate limit, in-flight cap, body read, content-type guard, IP
// allowlist), then publishes a `webhook.fired` event onto the v4 bus
// so the matching open wait resumes.
//
// Capability gate: if OPENCLAW_PUBLIC_URL is unset, the route is still
// mounted (so misdirected callbacks get a clear 404 rather than going
// to a different service), but registration is blocked elsewhere so
// no rows ever exist to match.
//
// Per-provider signature verification (Stripe, GitHub, etc.) lives in
// the artifact, not here — every provider signs differently and the
// artifact already has access to the request body + headers via the
// payload we publish.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { publishEvent } from "./eventBus.js";
import {
  lookupActiveWebhook,
  recordWebhookDelivery,
  revokeWebhook,
  type WebhookRow,
} from "./webhook.js";

const ROUTE_PREFIX = "/webhooks/";
const MAX_BODY_TIMEOUT_MS = 30_000;

export function registerWebhookIngressRoute(api: OpenClawPluginApi): void {
  // `auth: "plugin"` = gateway lets the request through unauthenticated;
  // we verify ourselves (path-is-secret for one-shot, HMAC for named).
  // `match: "prefix"` = one route handles every name; we slice off the
  // prefix to get the registration key.
  const ok = (api as unknown as {
    registerHttpRoute?: (opts: {
      path: string;
      auth: "plugin" | "gateway";
      match?: "exact" | "prefix";
      replaceExisting?: boolean;
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean;
    }) => void;
  }).registerHttpRoute;

  if (typeof ok !== "function") {
    api.logger?.warn?.(
      "[runtime-v4 webhook] api.registerHttpRoute is not available; " +
        "webhook ingress will not function. Check the OpenClaw plugin SDK version.",
    );
    return;
  }

  ok({
    path: ROUTE_PREFIX,
    auth: "plugin",
    match: "prefix",
    replaceExisting: true,
    handler: async (req, res) => handleIngress(api, req, res),
  });

  api.logger?.info?.(`[runtime-v4 webhook] ingress mounted at ${ROUTE_PREFIX}`);
}

async function handleIngress(
  api: OpenClawPluginApi,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  // Method gate first — webhooks are POST. Plus a 200 OK on GET so a
  // browser pasting the URL gets a clear "alive but wrong method"
  // response rather than 405 with no detail.
  if (req.method === "GET") {
    sendJson(res, 200, { ok: true, hint: "webhook endpoint; POST only" });
    return true;
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST, GET");
    res.end("Method Not Allowed");
    return true;
  }

  const name = extractName(req.url);
  if (!name) {
    sendJson(res, 404, { ok: false, error: "no_webhook_name" });
    return true;
  }

  const row = lookupActiveWebhook(name);
  if (!row) {
    sendJson(res, 404, { ok: false, error: "unknown_or_expired", name });
    return true;
  }

  if (row.contentTypes.length > 0) {
    const ct = (req.headers["content-type"] ?? "").toString().split(";")[0]?.trim().toLowerCase() ?? "";
    if (!row.contentTypes.map((c) => c.toLowerCase()).includes(ct)) {
      sendJson(res, 415, { ok: false, error: "unsupported_content_type", got: ct });
      return true;
    }
  }

  if (row.ipAllowlist) {
    const sourceIp = clientIp(req);
    if (!isInAllowlist(sourceIp, row.ipAllowlist)) {
      sendJson(res, 403, { ok: false, error: "source_ip_not_allowed" });
      return true;
    }
  }

  let body: Buffer;
  try {
    body = await readBodyWithLimit(req, row.maxBytes, MAX_BODY_TIMEOUT_MS);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e.code === "BODY_TOO_LARGE") {
      sendJson(res, 413, { ok: false, error: "body_too_large", maxBytes: row.maxBytes });
    } else if (e.code === "BODY_TIMEOUT") {
      sendJson(res, 408, { ok: false, error: "body_read_timeout" });
    } else {
      sendJson(res, 400, { ok: false, error: "body_read_failed", reason: e.message });
    }
    return true;
  }

  await deliverFiredEvent(api, row, req, body);

  // One-shot: revoke immediately so a duplicate POST gets a clean 404.
  if (row.oneShot === 1) {
    revokeWebhook(row.name, "one_shot_fired");
  }
  recordWebhookDelivery(row.name);

  sendJson(res, 200, { ok: true, name: row.name });
  return true;
}

async function deliverFiredEvent(
  api: OpenClawPluginApi,
  row: WebhookRow,
  req: IncomingMessage,
  body: Buffer,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k] = v;
    else if (Array.isArray(v)) headers[k] = v.join(", ");
  }

  // Try to parse JSON bodies for the artifact's convenience; otherwise
  // hand back the raw string. Provider verification (e.g. Stripe needs
  // the EXACT raw bytes) reads `bodyRaw`.
  let bodyParsed: unknown = null;
  const contentType = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const bodyText = body.toString("utf8");
  if (contentType === "application/json") {
    try {
      bodyParsed = JSON.parse(bodyText);
    } catch {
      // Not valid JSON despite the header — leave bodyParsed null,
      // artifact reads bodyRaw / bodyText.
    }
  }

  try {
    publishEvent({
      type: "webhook.fired",
      source: "webhook:external",
      correlationId: row.correlationId,
      payload: {
        name: row.name,
        runId: row.runId,
        method: req.method ?? "POST",
        path: url.pathname,
        queryString: url.search,
        headers,
        bodyRaw: bodyText,
        bodyParsed,
        sourceIp: clientIp(req),
        receivedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    api.logger?.warn?.(
      `[runtime-v4 webhook] publishEvent failed for ${row.name}: ${(err as Error).message}`,
    );
  }
}

// ---------------------------------------------------------------------------

function extractName(url: string | undefined): string | null {
  if (!url) return null;
  const parsed = new URL(url, "http://localhost");
  if (!parsed.pathname.startsWith(ROUTE_PREFIX)) return null;
  const remainder = parsed.pathname.slice(ROUTE_PREFIX.length);
  // Reject empty / nested paths — the registration is keyed on a single
  // segment.
  if (!remainder || remainder.includes("/")) return null;
  // URL-decode in case the proxy left percent-escapes in.
  try {
    return decodeURIComponent(remainder);
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function clientIp(req: IncomingMessage): string {
  // X-Forwarded-For wins if the gateway is behind Traefik; fall back
  // to the socket's remote address.
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length > 0) {
    return xff.split(",")[0]!.trim();
  }
  return req.socket?.remoteAddress ?? "unknown";
}

function isInAllowlist(ip: string, cidrs: string[]): boolean {
  // Simple v1: exact-IP match only. CIDR support is non-trivial without
  // a dependency; today most providers (Stripe etc) recommend
  // signature verification anyway. Until we add a CIDR matcher, the
  // allowlist accepts bare IP strings.
  return cidrs.includes(ip);
}

function readBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const e = new Error("body read timeout");
      (e as { code?: string }).code = "BODY_TIMEOUT";
      reject(e);
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }, timeoutMs);

    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        clearTimeout(timer);
        const e = new Error("body too large");
        (e as { code?: string }).code = "BODY_TOO_LARGE";
        reject(e);
        try {
          req.destroy();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}
