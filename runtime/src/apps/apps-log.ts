/**
 * The apps log: `[apps] lvl=<level> evt=<name> ...`. A confirmed remove deletes an app's files with no trash, so its
 * outcome always gets a line; a method or a tool action that throws is a fault, logged once by the handler or the tool
 * that answers it; a staging folder a refused write could not clean up is logged where the cleanup gives up. Ids,
 * codes and counts only, never file content.
 *
 * The event names never change once shipped; tests import them from here.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";

export const APP_REMOVED_EVT = "app-removed";
export const APP_REMOVE_REFUSED_EVT = "app-remove-refused";
export const APPS_METHOD_FAILED_EVT = "apps-method-failed";
export const APPS_TOOL_FAILED_EVT = "apps-tool-failed";
export const APP_STAGING_LEFT_EVT = "app-staging-left";
/** An app credential minted for the operator's page (`app-session-rpc.ts`). */
export const APP_SESSION_MINTED_EVT = "app-session-minted";
/** A site-wide app credential minted from a stored `scope: "site"` page item (`app-session-rpc.ts`). */
export const APP_SITE_WIDE_MINT_EVT = "app-site-wide-mint";
/** One-time operator confirmation recorded for an app to run site-wide (`site-wide-confirm.ts`). */
export const APP_SITE_WIDE_CONFIRMED_EVT = "app-site-wide-confirmed";
/** App credentials ended (expired, revoked, the app removed, the minting device revoked), with the sockets closed. */
export const APP_SESSION_ENDED_EVT = "app-session-ended";
/** A connect frame with an app credential that is not live, not alone or not from a page (`app-credential-connect.ts`). */
export const APP_CONNECT_REFUSED_EVT = "app-connect-refused";
/** A page item was stored with `scope: "site"` (all-projects reach), recording app key, page, item and actor. */
export const APP_PAGE_SCOPE_SITE_EVT = "app-page-scope-site";

/** The part of the tagged logger the apps code uses, so a test hands in a fake. */
export type AppsLog = Pick<TaggedLogger, "info" | "warn" | "error">;

let shared: AppsLog | null = null;

export function appsLog(): AppsLog {
  shared ??= createTaggedLogger(createSubsystemLogger("apps"), "apps");
  return shared;
}

/** A code safe to log or answer for a thrown value: an errno code or one of our own snake_case codes, never text. */
export function safeErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) {
    return code;
  }
  const message = error instanceof Error ? error.message : "";
  return /^[a-z][a-z0-9_]{0,60}$/.test(message) ? message : "unexpected";
}
