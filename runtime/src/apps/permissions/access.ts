/**
 * What an app holds: its credential's scopes, whether it is this installation's, and whether it acts as the owner.
 *
 * This installation's own apps are the operator, like the UI (Frank, 24 Nov 2026, 23:00-23:03): their credential holds
 * the scopes of the device that minted it (`appScopesAtMint`, R7-1: never more than that device), and one minted by a
 * device with owner authority acts as the owner (`appActsAsOwner`, which every owner judgement derives from).
 *
 * Layer 3's "full access" permission (decision 5 of 21 Nov 2026) is for downloaded third-party apps, which do not
 * exist yet. When it is built, `appHoldsFullAccess` is where it is read, beside the per-app settings that a
 * downloaded app's reach will need.
 *
 * "Act" is not a gateway scope and is not made one: the methods that start agent work are named here
 * (`APP_ACT_METHODS`), so a downloaded app's settings can gate them.
 */

import { READ_SCOPE, WRITE_SCOPE } from "../../gateway/method-scopes.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appConnectionOf, type AppMarkedClient } from "./identity.js";

/**
 * The scopes an app that is not this installation's is minted with (`appScopesAtMint`), whatever its connect frame
 * asks for: never admin, which passes every scope check and makes a chat message the owner's (the design review of
 * 21 Nov 2026). This installation's apps hold their minting device's scopes instead.
 */
export const APP_CREDENTIAL_SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;

/**
 * The methods that start agent work on a session: an app's "act", beside its read and write (the design review asked
 * that `sessions.send` count as act, not write). `sessions.create` carrying a first message starts work too; it is
 * left to layer 3, which reads its parameters. `access.test.ts` holds every name to a classified gateway method.
 */
export const APP_ACT_METHODS: ReadonlySet<string> = new Set([
  "sessions.send",
  "chat.send",
  "agent",
  "chat.appendMessage",
]);

/** Layer 3's full-access permission. No app holds it in layer 1. */
export function appHoldsFullAccess(_app: AppConnectionMark): boolean {
  return false;
}

/**
 * Is this one of this installation's own apps: Arc's own, or a project's? Every app is, today. A project's app is the
 * operator's too, not only Arc's (`source: "arc"`): Frank decided it, 24 Nov 2026, "this is the operators agents", so
 * do not narrow this to Arc's own. When apps downloaded from somewhere else exist, this is where they answer no, from
 * their install record, and their per-app permissions are read in its place (Frank, 24 Nov 2026, 23:02: such apps will
 * be outside by default). Not built.
 */
export function appIsThisInstallations(_app: Pick<AppConnectionMark, "source" | "name" | "projectId">): boolean {
  return true;
}

/**
 * May this app's request act as the owner: the session's sticky owner stamp, the owner-only tools, `/approve`,
 * `/config` and `/exec`, a steer into a running turn that may be the owner's, and an inside origin? Yes for this
 * installation's own apps that a device with owner authority opened (`mintedByOwner`): an app's chat is the operator talking, as their own UI is (Frank, 24 Nov 2026, 23:02-23:03:
 * "if the app has a chat ability - or can send messages it's the operator talking"). The one owner of that answer:
 * `sender.ts` derives every app sender field from it.
 */
export function appActsAsOwner(app: AppConnectionMark): boolean {
  // Never more than the device that opened it: a credential a device without owner authority minted (one with only
  // operator.write) is no owner's (the #208 delta look, R7-1).
  return (appIsThisInstallations(app) && app.mintedByOwner === true) || appHoldsFullAccess(app);
}

/**
 * Is this connection an app that is the operator, for the operator-only judgements (`isAgentConfigWriter` and so
 * `isOperatorCaller`, `isOperatorChatConnection`, `personDrivenConnection`, the voice call's origin): true for an app
 * that acts as the owner (`appActsAsOwner`), false for any other app, undefined for a connection that is no app, whose
 * judgement is its own. This installation's apps are the operator, "like the UI" (Frank, 24 Nov 2026, 23:00-23:03),
 * so a door that asks this treats them as the operator's own page, and their reach stays capped by the scopes of the
 * device that minted them (R7-1: an app never gets more than that device).
 */
export function appIsTheOperator(client: AppMarkedClient): boolean | undefined {
  const app = appConnectionOf(client);
  return app === undefined ? undefined : appActsAsOwner(app);
}

/**
 * The scopes an app credential is minted with. This installation's apps hold the scopes of the device that minted
 * them, so an owner's page gives its app admin, approvals and pairing, and a device with only read and write gives
 * read and write: never more than that device, and an app that mints another can give it no more than itself. Any
 * other app (a downloaded one, none yet) gets read and write only.
 */
export function appScopesAtMint(
  app: Pick<AppConnectionMark, "source" | "name" | "projectId">,
  deviceScopes: readonly string[] | undefined,
): string[] {
  if (!appIsThisInstallations(app)) {
    return [...APP_CREDENTIAL_SCOPES];
  }
  return [
    ...new Set((deviceScopes ?? []).filter((scope) => typeof scope === "string" && scope.startsWith("operator."))),
  ];
}
