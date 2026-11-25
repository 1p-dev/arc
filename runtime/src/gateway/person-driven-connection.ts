/**
 * Whether a gateway connection is a person's own page: the one judgement every
 * human-only method reads (`a2a.pair.approve`, `a2a.pair.code`, and the sharing
 * round's `shares.create`, `shares.join`, `shares.requests.answer`,
 * `shares.wake`, private-repo/1p/plans/shared-documents/ finding 6). Lifted out of
 * `server-methods/a2a.ts` (B5) so the A2A handlers and the shares handlers read
 * one copy.
 *
 * AN ALLOW-LIST, AND IT WAS A DENY-LIST, and the deny-list was refusing the
 * wrong party. It named `cli` and `backend` and let everything else through:
 * `node`, `probe`, `test`, `webchat` and -- read as a person on purpose -- an
 * ABSENT mode, so a bespoke WebSocket client with operator scopes and no
 * `client` block reached `a2a.pair.approve`. Worse in the other direction: the
 * control UI declares `mode: "backend"`, so the deny-list turned away the
 * actual Connections page. The browser now declares `ui`, which is what it is,
 * and this is the set of modes that ARE a person's page. An absent mode is
 * refused rather than assumed.
 *
 * WHAT IT IS WORTH, EXACTLY, AND IT IS UNCHANGED. `client.mode` is
 * self-declared in the connect frame, so an allow-list raises the bar and is
 * still not a boundary: anything that can already run as the operator can
 * declare `ui`. `1p gateway call` is unvalidated and runs with the CLI's
 * default operator scopes. That is the same statement this house already makes
 * about `device.pair.approve`: no model-driven surface reaches these, and an
 * agent that can execute shell as the operator IS the operator.
 */

import { appIsTheOperator, type AppMarkedClient } from "../apps/permissions/index.js";
import { GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";

const PERSON_CLIENT_MODES = new Set<string>([GATEWAY_CLIENT_MODES.UI, GATEWAY_CLIENT_MODES.WEBCHAT]);

/** The same set, for the pin that reads the browser's own source; exported rather than restated. */
export const PERSON_CLIENT_MODES_FOR_TESTS: ReadonlySet<string> = PERSON_CLIENT_MODES;

export type PersonDrivenClient =
  | ({ connect?: { client?: { mode?: string } } } & NonNullable<AppMarkedClient>)
  | null
  | undefined;

export function personDrivenConnection(client: PersonDrivenClient): boolean {
  // An Arc app's connection: this installation's app that an owner's device minted is the person, like the UI (Frank,
  // 24 Nov 2026, 23:00-23:03), capped by that device's scopes; any other app never shares, joins, answers a share
  // request, pairs a peer or signs a request, whatever mode it declared (the runtime writes `app` over it anyway).
  const appAsOperator = appIsTheOperator(client);
  if (appAsOperator !== undefined) {
    return appAsOperator;
  }
  const mode = client?.connect?.client?.mode;
  // An absent mode is NOT a person. It used to be read as one, for older
  // clients that send none; every client in this repository sends one, and
  // "assume the caller is a human when it declines to say" is the shape of the
  // hole rather than a kindness to it.
  return typeof mode === "string" && PERSON_CLIENT_MODES.has(mode);
}
