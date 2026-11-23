/**
 * Is this connection an Arc app's? One open app connects as its own client with an app credential
 * (`apps/app-credential.ts`), and the connect handler marks it `client.internal.app`, a server-side fact no connect
 * frame can set. Structural on purpose, so a predicate that asks it takes on no import.
 */

import type { AppConnectionMark } from "../app-credential.js";

export type AppMarkedClient = { internal?: { app?: AppConnectionMark } } | null | undefined;

export function appConnectionOf(client: AppMarkedClient): AppConnectionMark | undefined {
  return client?.internal?.app;
}

export function isAppClient(client: AppMarkedClient): boolean {
  return appConnectionOf(client) !== undefined;
}

/**
 * The app a connection is, as a key naming it among other callers (`app:<source>:<name>`), or undefined for any other
 * connection: for a resource an app holds as its own, apart from the person's and their agents' (GitHub Copilot's
 * "Sign in with GitHub": its own cap of pending sign-ins, and only its own to read).
 */
export function appCallerKey(client: AppMarkedClient): string | undefined {
  const app = appConnectionOf(client);
  return app ? `app:${app.source}:${app.name}` : undefined;
}
