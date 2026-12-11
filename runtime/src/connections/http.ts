import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConnectionClientAdapterId, ConnectionClientCapability } from "../plugins/types.js";
import {
  BROKERED_CALLBACK_PATH,
  BROKERED_FINISH_PATH,
  BROKERED_RESULT_PATH,
  brokeredCapabilityLabel,
  brokeredResultLocation,
  brokeredSpaFinishLocation,
  clearBrokeredConfirmCookie,
  readBrokeredConfirmCookie,
  renderBrokeredResultPage,
} from "./brokered/flow.js";
import { oauthCompletionHtml } from "./oauth-utils.js";
import type { ConnectionService } from "./service.js";

type Logger = { warn(message: string): void };

const MAX_FINISH_BODY_BYTES = 8 * 1024;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function wantsJson(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  return accept.includes("application/json") || contentType.includes("application/json");
}

function sendPlain(res: ServerResponse, statusCode: number, text: string): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(text);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown, setCookie?: string): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  if (setCookie) {
    res.setHeader("Set-Cookie", setCookie);
  }
  res.end(JSON.stringify(payload));
}

function sendHtml(res: ServerResponse, statusCode: number, html: string, setCookie?: string): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  if (setCookie) {
    res.setHeader("Set-Cookie", setCookie);
  }
  res.end(html);
}

function sendRedirect(res: ServerResponse, location: string, setCookie?: string): void {
  res.statusCode = 303;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  if (setCookie) {
    res.setHeader("Set-Cookie", setCookie);
  }
  res.end();
}

function finishPageHtml(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 34rem; margin: 4rem auto; padding: 0 1.25rem; color: #111827; line-height: 1.5; }
    h1 { font-size: 1.25rem; margin-bottom: 0.75rem; }
    p { margin: 0.5rem 0; color: #374151; }
    ul { padding-left: 1.25rem; margin: 0.75rem 0; }
    li { margin: 0.25rem 0; }
    .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; }
    button, a.btn { display: inline-block; font: inherit; font-weight: 500; padding: 0.5rem 1rem; border-radius: 0.375rem; text-decoration: none; cursor: pointer; }
    .primary { background: #111827; color: #ffffff; border: 1px solid #111827; }
    .secondary { background: #ffffff; color: #111827; border: 1px solid #d1d5db; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${bodyHtml}
</body>
</html>`;
}

function renderSignInRequiredPage(input: { intentId: string; label: string }): string {
  const finishHref = brokeredSpaFinishLocation(input.intentId);
  return finishPageHtml(
    "Sign in to this install to finish connecting",
    `<p>Sign in to this install to finish connecting ${escapeHtml(input.label)}.</p>
<p>If you started this from a chat app such as Telegram or email, open the link below to sign in and confirm which account to connect. Unfinished connections expire after 10 minutes.</p>
<div class="actions"><a class="btn primary" href="${escapeHtml(finishHref)}">Sign in to finish connecting</a></div>`,
  );
}

function renderConfirmPage(input: {
  intentId: string;
  adapter: ConnectionClientAdapterId;
  label: string;
  accountEmail?: string;
  capabilities: readonly ConnectionClientCapability[];
  csrfToken: string;
}): string {
  const heading = input.accountEmail
    ? `Connect ${input.accountEmail} to this install?`
    : `Connect ${input.label} to this install?`;
  const capsList =
    input.capabilities.length > 0
      ? `<ul>${input.capabilities
          .map((cap) => `<li>${escapeHtml(brokeredCapabilityLabel(input.adapter, cap))}</li>`)
          .join("")}</ul>`
      : "<p>No permissions were granted for this connection.</p>";
  return finishPageHtml(
    heading,
    `<p>Services granted for ${escapeHtml(input.label)}:</p>
${capsList}
<form method="POST" action="${BROKERED_FINISH_PATH}">
  <input type="hidden" name="intent" value="${escapeHtml(input.intentId)}" />
  <input type="hidden" name="csrfToken" value="${escapeHtml(input.csrfToken)}" />
  <div class="actions">
    <button class="primary" type="submit" name="action" value="confirm">Connect</button>
    <button class="secondary" type="submit" name="action" value="cancel">Cancel</button>
  </div>
</form>`,
  );
}

function isSameOriginPost(req: IncomingMessage): boolean {
  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string" && secFetchSite.trim()) {
    if (secFetchSite.trim().toLowerCase() !== "same-origin") {
      return false;
    }
  }
  const originHeader = req.headers.origin;
  const hostHeader = req.headers.host;
  if (
    typeof originHeader !== "string" ||
    !originHeader.trim() ||
    typeof hostHeader !== "string" ||
    !hostHeader.trim()
  ) {
    return false;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:") {
    return false;
  }
  return parsedOrigin.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

async function readFinishPostBody(req: IncomingMessage): Promise<Record<string, string> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_FINISH_BODY_BYTES) {
      return null;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const record = parsed as Record<string, unknown>;
      return {
        intent:
          typeof record.intent === "string"
            ? record.intent
            : typeof record.intentId === "string"
              ? record.intentId
              : "",
        action: typeof record.action === "string" ? record.action : "",
        csrfToken: typeof record.csrfToken === "string" ? record.csrfToken : "",
      };
    } catch {
      return null;
    }
  }
  const params = new URLSearchParams(raw);
  return {
    intent: params.get("intent") ?? params.get("intentId") ?? "",
    action: params.get("action") ?? "",
    csrfToken: params.get("csrfToken") ?? "",
  };
}

export function createConnectionOAuthHttpHandler(input: {
  service: ConnectionService;
  /** Verifies that the HTTP request carries a valid operator session for this install. Defaults to false (fail-closed). */
  authorizeOperatorSession?: (req: IncomingMessage) => Promise<boolean>;
  logger?: Logger;
}): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const isOperator = async (req: IncomingMessage): Promise<boolean> => {
    if (!input.authorizeOperatorSession) {
      return false;
    }
    try {
      return (await input.authorizeOperatorSession(req)) === true;
    } catch {
      return false;
    }
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // The runtime owns every /oauth/* path, so a malformed or unknown adapter
    // route cannot fall through to a plugin or the control UI.
    if (!url.pathname.startsWith("/oauth/")) {
      return false;
    }
    if (url.pathname === BROKERED_RESULT_PATH) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        sendPlain(res, 405, "Method Not Allowed");
        return true;
      }
      const rendered = renderBrokeredResultPage({
        status: url.searchParams.get("status"),
        adapter: url.searchParams.get("adapter"),
      });
      sendHtml(res, rendered.statusCode, rendered.html);
      return true;
    }
    if (url.pathname === BROKERED_CALLBACK_PATH) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        sendPlain(res, 405, "Method Not Allowed");
        return true;
      }
      try {
        const result = await input.service.brokeredCallback({
          intent: url.searchParams.get("intent") ?? undefined,
          handle: url.searchParams.get("handle") ?? undefined,
          error: url.searchParams.get("error") ?? undefined,
        });
        sendRedirect(res, result.location, result.setCookie);
      } catch {
        // Never log req.url, query strings, handles, or raw error messages on the brokered callback path.
        input.logger?.warn("[connections] brokered OAuth callback failed unexpectedly");
        sendRedirect(res, brokeredResultLocation("failed"));
      }
      return true;
    }
    if (url.pathname === BROKERED_FINISH_PATH) {
      const cfinCookie = readBrokeredConfirmCookie(req.headers.cookie);
      if (req.method === "GET") {
        const operatorOk = await isOperator(req);
        const inspected = await input.service.brokeredFinishInspect({
          intent: url.searchParams.get("intent") ?? undefined,
          cfinCookie,
          isOperatorSession: operatorOk,
        });
        const clearCookie =
          "clearCookie" in inspected && inspected.clearCookie ? clearBrokeredConfirmCookie() : undefined;
        if (wantsJson(req)) {
          switch (inspected.kind) {
            case "confirm":
              sendJson(res, 200, inspected);
              return true;
            case "sign_in_required":
              sendJson(res, 401, {
                error: "sign_in_required",
                message: "Sign in to this install to finish connecting",
                finishUrl: brokeredSpaFinishLocation(inspected.intentId),
                adapter: inspected.adapter,
                label: inspected.label,
              });
              return true;
            case "browser_mismatch":
              sendJson(
                res,
                403,
                {
                  error: "browser_mismatch",
                  message:
                    "This connection link was opened in a different browser and has been cancelled. Return to Arc and connect again.",
                },
                clearCookie,
              );
              return true;
            case "expired":
              sendJson(
                res,
                410,
                {
                  error: "expired",
                  message:
                    "This pending connection expired after 10 minutes and was cancelled. Return to Arc and connect again.",
                },
                clearCookie,
              );
              return true;
            case "already_complete":
              sendJson(
                res,
                200,
                { status: "already_complete", adapter: inspected.adapter, label: inspected.label },
                clearCookie,
              );
              return true;
            case "not_found":
              sendJson(
                res,
                404,
                { error: "not_found", message: "This pending connection has expired or does not exist." },
                clearCookie,
              );
              return true;
          }
        }
        switch (inspected.kind) {
          case "confirm":
            sendHtml(res, 200, renderConfirmPage(inspected));
            return true;
          case "sign_in_required":
            sendHtml(res, 401, renderSignInRequiredPage(inspected));
            return true;
          case "browser_mismatch":
            sendHtml(
              res,
              403,
              oauthCompletionHtml(
                "Connection cancelled",
                "This connection link was opened in a different browser and has been cancelled. Return to Arc and connect again.",
              ),
              clearCookie,
            );
            return true;
          case "expired":
            sendHtml(
              res,
              410,
              oauthCompletionHtml(
                "Connection expired",
                "This pending connection expired after 10 minutes and was cancelled. Return to Arc and connect again.",
              ),
              clearCookie,
            );
            return true;
          case "already_complete": {
            const rendered = renderBrokeredResultPage({ status: "connected", adapter: inspected.adapter });
            sendHtml(res, rendered.statusCode, rendered.html, clearCookie);
            return true;
          }
          case "not_found": {
            const rendered = renderBrokeredResultPage({ status: "not_found" });
            sendHtml(res, rendered.statusCode, rendered.html, clearCookie);
            return true;
          }
        }
      }
      if (req.method === "POST") {
        if (!isSameOriginPost(req)) {
          if (wantsJson(req)) {
            sendJson(res, 403, { error: "invalid_origin", message: "Cross-origin requests are not allowed." });
          } else {
            sendHtml(res, 403, oauthCompletionHtml("Request refused", "Cross-origin requests are not allowed."));
          }
          return true;
        }
        const operatorOk = await isOperator(req);
        if (!operatorOk) {
          if (wantsJson(req)) {
            sendJson(res, 401, {
              error: "sign_in_required",
              message: "Sign in to this install to finish connecting",
            });
          } else {
            sendHtml(
              res,
              401,
              oauthCompletionHtml(
                "Sign in to this install to finish connecting",
                "Sign in to this install, then connect again from the Connections page.",
              ),
            );
          }
          return true;
        }
        const body = await readFinishPostBody(req);
        if (!body) {
          sendPlain(res, 400, "Invalid request body");
          return true;
        }
        const submitted = await input.service.brokeredFinishSubmit({
          intent: body.intent,
          action: body.action,
          cfinCookie,
          csrfToken: body.csrfToken,
          isOperatorSession: true,
        });
        const clearCookie =
          "clearCookie" in submitted && submitted.clearCookie ? clearBrokeredConfirmCookie() : undefined;
        if (wantsJson(req)) {
          switch (submitted.kind) {
            case "connected":
              sendJson(
                res,
                200,
                {
                  status: "connected",
                  adapter: submitted.adapter,
                  label: submitted.label,
                  ...(submitted.accountEmail ? { accountEmail: submitted.accountEmail } : {}),
                },
                clearCookie,
              );
              return true;
            case "cancelled":
              sendJson(
                res,
                200,
                { status: "cancelled", adapter: submitted.adapter, label: submitted.label },
                clearCookie,
              );
              return true;
            case "unauthorized":
              sendJson(res, 401, {
                error: "sign_in_required",
                message: "Sign in to this install to finish connecting",
              });
              return true;
            case "invalid_csrf":
              sendJson(res, 403, { error: "invalid_csrf", message: "Invalid confirmation token." });
              return true;
            case "browser_mismatch":
              sendJson(
                res,
                403,
                {
                  error: "browser_mismatch",
                  message:
                    "This connection link was opened in a different browser and has been cancelled. Return to Arc and connect again.",
                },
                clearCookie,
              );
              return true;
            case "expired":
              sendJson(
                res,
                410,
                {
                  error: "expired",
                  message:
                    "This pending connection expired after 10 minutes and was cancelled. Return to Arc and connect again.",
                },
                clearCookie,
              );
              return true;
            case "not_found":
              sendJson(res, 404, {
                error: "not_found",
                message: "This pending connection has expired or does not exist.",
              });
              return true;
          }
        }
        switch (submitted.kind) {
          case "connected":
            sendRedirect(res, brokeredResultLocation("connected", submitted.adapter), clearCookie);
            return true;
          case "cancelled":
            sendRedirect(res, brokeredResultLocation("cancelled", submitted.adapter), clearCookie);
            return true;
          case "unauthorized":
            sendHtml(
              res,
              401,
              oauthCompletionHtml(
                "Sign in to this install to finish connecting",
                "Sign in to this install, then connect again from the Connections page.",
              ),
            );
            return true;
          case "invalid_csrf":
            sendHtml(res, 403, oauthCompletionHtml("Request refused", "Invalid confirmation token."));
            return true;
          case "browser_mismatch":
            sendHtml(
              res,
              403,
              oauthCompletionHtml(
                "Connection cancelled",
                "This connection link was opened in a different browser and has been cancelled. Return to Arc and connect again.",
              ),
              clearCookie,
            );
            return true;
          case "expired":
            sendHtml(
              res,
              410,
              oauthCompletionHtml(
                "Connection expired",
                "This pending connection expired after 10 minutes and was cancelled. Return to Arc and connect again.",
              ),
              clearCookie,
            );
            return true;
          case "not_found": {
            const rendered = renderBrokeredResultPage({ status: "not_found" });
            sendHtml(res, rendered.statusCode, rendered.html);
            return true;
          }
        }
      }
      res.setHeader("Allow", "GET, POST");
      sendPlain(res, 405, "Method Not Allowed");
      return true;
    }
    const match = /^\/oauth\/([a-z0-9][a-z0-9-]{0,63})\/callback$/u.exec(url.pathname);
    if (!match || !input.service.hasAdapter(match[1])) {
      sendPlain(res, 404, "Not Found");
      return true;
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendPlain(res, 405, "Method Not Allowed");
      return true;
    }
    try {
      const result = await input.service.oauthCallback(match[1], {
        state: url.searchParams.get("state") ?? undefined,
        code: url.searchParams.get("code") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
        iss: url.searchParams.get("iss") ?? undefined,
      });
      sendHtml(res, result.statusCode, result.html);
    } catch (error) {
      input.logger?.warn(
        `[connections] OAuth callback failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
      );
      sendHtml(
        res,
        500,
        oauthCompletionHtml(
          "Connection not completed",
          "Return to Arc and connect it again, on the Connections page or in the chat.",
        ),
      );
    }
    return true;
  };
}
