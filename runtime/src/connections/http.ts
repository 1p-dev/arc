import type { IncomingMessage, ServerResponse } from "node:http";
import { oauthCompletionHtml } from "./oauth-utils.js";
import type { ConnectionService } from "./service.js";

type Logger = { warn(message: string): void };

function sendPlain(res: ServerResponse, statusCode: number, text: string): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(text);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.statusCode = statusCode;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.end(html);
}

export function createConnectionOAuthHttpHandler(input: {
  service: ConnectionService;
  logger?: Logger;
}): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Preserve the plugin-owned legacy /oauth/callback route used by rclone.
    // The gateway owns every other /oauth/* path so malformed or unknown
    // adapter routes cannot fall through to a plugin or the control UI.
    if (!url.pathname.startsWith("/oauth/") || url.pathname === "/oauth/callback") return false;
    const match = /^\/oauth\/([a-z0-9][a-z0-9-]{0,63})\/callback$/u.exec(url.pathname);
    if (!match || !input.service.hasAdapter(match[1]!)) {
      sendPlain(res, 404, "Not Found");
      return true;
    }
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendPlain(res, 405, "Method Not Allowed");
      return true;
    }
    try {
      const result = await input.service.oauthCallback(match[1]!, {
        state: url.searchParams.get("state") ?? undefined,
        code: url.searchParams.get("code") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
      });
      sendHtml(res, result.statusCode, result.html);
    } catch (error) {
      input.logger?.warn(
        `[connections] OAuth callback failed unexpectedly: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      sendHtml(
        res,
        500,
        oauthCompletionHtml(
          "Connection not completed",
          "Return to Easy and restart the connection from the chat.",
        ),
      );
    }
    return true;
  };
}
