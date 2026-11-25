import type { Page } from "@playwright/test";

/**
 * What a page with no runtime behind it logs to its console that is no app bug, for the specs that open the sign-in
 * screen and check nothing else went wrong:
 *
 * - WebSocket connect failures, and the service worker's and the certificate's complaints over the dev server's
 *   self-signed HTTPS;
 * - a 500 on a route the dev server forwards to the runtime (`server.proxy` in vite.config.ts). The screen asks
 *   `/api/auth/gateway-status` how the instance signs people in and `/__branding__/settings.json` for its logo, and
 *   with nothing listening at the proxy's target the dev server answers 500 for each, which the browser logs as
 *   "Failed to load resource". A 500 from any other path is still an error.
 */
const SOCKET_OR_CERTIFICATE = /WebSocket|ws:\/\/|wss:\/\/|ServiceWorker|SSL certificate/i;
const RUNTIME_ROUTE = /^\/(api|mcp|__branding__|__apps__|__avatars__|__files__|__jobs__)(\/|$)/;
const FAILED_500 = /Failed to load resource: the server responded with a status of 500/;

/** The page's errors from now on (an uncaught one, or a console error), without the noise above. */
export function collectAppErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    const text = String(error);
    if (!SOCKET_OR_CERTIFICATE.test(text)) errors.push(text);
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (SOCKET_OR_CERTIFICATE.test(text)) return;
    const url = message.location().url;
    if (FAILED_500.test(text) && url && RUNTIME_ROUTE.test(new URL(url).pathname)) return;
    errors.push(text);
  });
  return errors;
}
