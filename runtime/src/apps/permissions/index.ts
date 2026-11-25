/**
 * What an Arc app's connection may do: the one place the whole rule is read, and the only entry every door imports.
 * The parts beside this file are private to it (`permissions.guard.test.ts` fails an import of one from outside).
 *
 * An app reaches the gateway as the person who opened it, with its own credential, read and write, and never as the
 * person's own hand on a consent (the design review of 21 Nov 2026). The parts:
 *
 * - `identity.ts`: is this connection an app's (`isAppClient`, `appConnectionOf`, `appCallerKey`), from the server-side
 *   mark the connect handler sets (`gateway/server/ws-connection/message-handler.ts`, `appConnectionMark`).
 * - `access.ts`: the scopes an app credential carries (`APP_CREDENTIAL_SCOPES`), and `appActsAsOwner`: yes for this
 *   installation's own apps (`appIsThisInstallations`, the seam where a downloaded app will answer no), whose turns are
 *   the operator's, inside, as the UI's are (Frank, 24 Nov 2026). Layer 3's full-access permission is read there and
 *   nowhere else: it will turn on admin and the approvals and pairing groups together. `APP_ACT_METHODS` names the
 *   methods that start agent work, which layer 3's access levels gate; in layer 1 every app holds act.
 * - `method-fence.ts`: the methods an app is refused whatever its scopes, the operator's answers it reaches only when it
 *   acts as the owner, and its credential live on every call. There is no allow-list: this installation's apps reach
 *   instance-wide and undeclared methods as the operator's page does.
 * - `param-rules.ts`: the parameters an app is refused on a method it may call, as a table (`APP_REFUSED_PARAMS`).
 * - `event-fence.ts`: the broadcast events an app hears.
 * - `project-fence.ts`: project scope (decision D-eb4868af24c2, 23 Nov 2026). A project method is held to the call's
 *   project by its declared filter: every session, project, job and linked entity the request names, by name or by
 *   value (`project-touch.ts`), must be in that project, and the reads that would cover every project are pinned to it
 *   (`appProjectScope`); an event about another project's session never reaches it (`appHearsPayload`). An
 *   instance-wide method or event holds nothing to a project. The store lookups are a dep (`AppProjectLookup`).
 * - `sender.ts`: the fields an app's message carries so no turn it starts acts as the owner or runs a command (`appSenderFields`, `appProvenanceMayCommand`), and who answered when an app answers (`appAnswerer`).
 *
 * Every door that asks it:
 *
 * - `gateway/server-methods.ts`, the gate every request takes: `appMethodRefusal` in `authorizeGatewayMethod`, then
 *   `appParamsRefusal` and `appProjectScope` with the request's parameters in `handleGatewayRequest`, before any
 *   handler. The handler gets the parameters `appProjectScope` pinned, when it pinned any.
 * - `gateway/server-broadcast.ts`: `appHearsEvent` and `appHearsPayload`, before an event's scope check.
 * - `gateway/app-project-lookup.ts`: the `AppProjectLookup` the gate and the broadcaster pass, from the project and
 *   session stores.
 * - `gateway/server-methods/chat-append.ts`: `appHostedChatRefusal`, held in the handler because a hosted chat is known
 *   only from the session store, and `appSenderFields(...).queuedInput` on the row it queues.
 * - `gateway/server-methods/chat.ts`: `appSenderFields`, for the owner resolver's connection and the message context.
 * - `gateway/server-methods/agent.ts`: `appSenderFields(...).ownerConnection`, for the owner resolver, and `textMayCommand` with `appProvenanceMayCommand`, so an app's text, sent now or queued, is never a command.
 * - `apps/app-credential.ts`: mints every credential with `APP_CREDENTIAL_SCOPES`.
 * - `apps/app-session-rpc.ts`: `appConnectionOf`, for `apps.session.context`, the no-op an app's host sends on a project switch.
 * - `gateway/app-connections.ts`: `appConnectionOf`, to close an ended credential's sockets.
 * - `gateway/server-methods/operator.ts`: `appAnswerer`, so an answer an app gives an operator request is recorded as
 *   the operator's from that app (`via: "arc-app"`, its key and title), never as the channel the params name.
 * - `gateway/server-methods/onboard-copilot-sign-in.ts`: `appCallerKey`, so an app's "Sign in with GitHub" is its
 *   own starter: it holds its own cap of pending sign-ins and reads only its own, never the operator's or an agent's
 *   (security review of lane O3, finding 3).
 *
 * The operator-only judgements, each the existing central answer for its kind of consent, ask `isAppClient` first:
 *
 * - `gateway/server-methods/agent-config-writer.ts`: `isAgentConfigWriter` is true for an app, so it writes config
 *   only as an agent may, and `isOperatorCaller` false (exec approvals, signed requests, `apps.session.*`,
 *   `memory_accounts.copy_start`).
 * - `gateway/person-driven-connection.ts`: `personDrivenConnection` is false (sharing, joining, peer pairing, signing).
 * - `ui-cards/index.ts`: `isOperatorChatConnection` is false (a card's answer, its saved values, a Vault ticket).
 * - `gateway/player-one-registrations/flowRuntimeGateway.ts`: `isAppClient`, so a flow run an app starts carries the
 *   maker origin `api` whatever build it names (T-inside-rule, item 11).
 * - `voice/call-starter-origin.ts`: `isAppClient`, so a Fast voice call an app starts is `api` (T-inside-rule, item 23).
 *
 * The readers of the fields `appSenderFields` builds:
 *
 * - `agents/session-owner-authority.ts`: `fromApp` makes the turn never the owner's, before the session's stamp.
 * - `auto-reply/templating.ts`: `SenderIsApp`, set only through `appSenderFields`.
 * - `auto-reply/command-auth.ts`: `SenderIsApp` is never the owner nor a command's sender, a wildcard included.
 * - `auto-reply/reply/agent-runner.ts`: `SenderIsApp` never steers into a running turn, which may be the owner's.
 *
 * A new door is added to this list in the change that adds it: `permissions.guard.test.ts` fails an app check (the
 * mark, `isAppClient`, `fromApp`, `SenderIsApp`) in any file this header does not name.
 */

export {
  APP_ACT_METHODS,
  APP_CREDENTIAL_SCOPES,
  appActsAsOwner,
  appIsTheOperator,
  appIsThisInstallations,
  appScopesAtMint,
} from "./access.js";
export { appHearsEvent } from "./event-fence.js";
export { appCallerKey, appConnectionOf, isAppClient, type AppMarkedClient } from "./identity.js";
export {
  APP_METHOD_REFUSED_CODE,
  APP_REFUSED_METHODS,
  APP_REFUSED_PREFIXES,
  APP_SESSION_ENDED_CODE,
  appMethodRefusal,
  type AppCredentialLiveness,
} from "./method-fence.js";
export {
  APP_REFUSED_PARAMS,
  APP_STAMPED_PARAMS,
  appHostedChatRefusal,
  appParamsRefusal,
  type AppParamRule,
  type AppRefusal,
  type AppRefusedParam,
} from "./param-rules.js";
export {
  APP_OUTSIDE_PROJECT_CODE,
  APP_PROJECT_PINS,
  appCallProject,
  appCascadeFilter,
  appHearsPayload,
  appProjectScope,
  appSessionInProject,
  type AppCall,
  type AppProjectLookup,
  type AppProjectScope,
} from "./project-fence.js";
export {
  ARC_APP_SOURCE_CHANNEL,
  appAnswerer,
  appResolverName,
  appInputProvenance,
  appProvenanceMayCommand,
  appSenderFields,
  type AppSenderFields,
  appTurnIsOutside,
  appTurnOrigin,
} from "./sender.js";
