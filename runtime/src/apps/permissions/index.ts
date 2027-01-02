/**
 * What an Arc app's connection may do: the one place the whole rule is read, and the only entry every door imports.
 * The parts beside this file are private to it (`permissions.guard.test.ts` fails an import of one from outside).
 *
 * An app reaches the gateway as the person who opened it, with its own credential. This installation's own apps, Arc's
 * and its projects', are the operator, like the UI, with no fence and no setting (Frank, 24 Nov 2026, 23:00-23:03; the
 * Arc lead's ruling of 25 Nov, 11:33-11:34): they hold the scopes of the device that minted them and never more (R7-1),
 * the project is their context and not their authority, and every message, answer and approval is marked with the app
 * it came from. A downloaded third-party app (none yet) keeps every refusal below until per-app settings exist. The
 * parts:
 *
 * - `identity.ts`: is this connection an app's (`isAppClient`, `appConnectionOf`, `appCallerKey`), from the server-side
 *   mark the connect handler sets (`gateway/server/ws-connection/message-handler.ts`, `appConnectionMark`).
 * - `access.ts`: the scopes an app credential carries (`appScopesAtMint`: its minting device's for this installation's
 *   apps, `APP_CREDENTIAL_SCOPES` otherwise), `appIsThisInstallations` (the seam where a downloaded app will answer
 *   no), `appActsAsOwner` (this installation's app that an owner's device minted: its turns are the operator's, inside)
 *   and `appIsTheOperator`, the answer the operator-only judgements ask. `APP_ACT_METHODS` names the methods that start
 *   agent work, which a downloaded app's settings will gate.
 * - `installation.ts`: `appIsThisInstallations`, the seam a downloaded app will answer no at, in a module of its own so
 *   a test standing in for a downloaded app reaches every answer that asks it.
 * - `method-fence.ts`: the credential live on every call; minting or renewing an app credential, which no app does
 *   (`APP_SESSION_METHODS`); and, for an app that is not this installation's only, the methods it is refused whatever
 *   its scopes. There is no allow-list.
 * - `param-rules.ts`: the parameters an app may not send, as tables: the stamps that mark every app's words as its own
 *   (`APP_STAMPED_PARAMS`), and what a downloaded app may not send beside them (`APP_REFUSED_PARAMS`).
 * - `event-fence.ts`: the broadcast events an app hears: what its scopes allow, for this installation's apps.
 * - `project-fence.ts`: project scope (decision D-eb4868af24c2, 23 Nov 2026). A project method is held to the call's
 *   project by its declared filter: every session, project, job and linked entity the request names, by name or by
 *   value (`project-touch.ts`), must be in that project, and the reads that would cover every project are pinned to it
 *   (`appProjectScope`); an event about another project's session never reaches it (`appHearsPayload`). An
 *   instance-wide method or event holds nothing to a project. The store lookups are a dep (`AppProjectLookup`).
 * - `sender.ts`: the fields an app's message carries, from `appActsAsOwner` (`appSenderFields`, `appProvenanceMayCommand`,
 *   `appMessageIsOutside`), and the marks of an app's answer and approval (`appAnswerer`, `appResolverName`).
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
 * - `gateway/server-methods/chat.ts`: `appSenderFields`, for the owner resolver's connection and the message context,
 *   and its owner connection again on the stop doors, so an app the operator opened may stop a coding harness's turn
 *   (`connectionStopsAsOperator`).
 * - `gateway/server-methods/agent.ts`: `appSenderFields(...).ownerConnection`, for the owner resolver, and `textMayCommand` with `appProvenanceMayCommand`, so an app's text, sent now or queued, is never a command.
 * - `gateway/server-methods/chat-queue-executors.ts`: `isOwnerAppProvenance`, so a queued command of an app that acts as
 *   the owner runs as the operator's.
 * - `apps/app-credential.ts`: mints a credential with the scopes it is handed, `APP_CREDENTIAL_SCOPES` when none.
 * - `apps/app-session-rpc.ts`: `appScopesAtMint` for every mint, and `appConnectionOf`, for the device an app mints as
 *   and for `apps.session.context`, the no-op an app's host sends on a project switch.
 * - `apps/site-wide-rpc.ts`: `appConnectionOf`, so `apps.siteWide.confirm` refuses every app connection in addition to
 *   the method gate.
 * - `apps/rpc.ts`: `appConnectionOf`, so a page tab at whole-site scope is set or kept only by the owner operator's own
 *   connection (`apps.pages.create`, `update` and `reset`), never by an app's, as `apps.siteWide.confirm` refuses one.
 * - `gateway/app-connections.ts`: `appConnectionOf`, to close an ended credential's sockets.
 * - `gateway/server-methods/operator.ts`: `appAnswerer`, so an answer an app gives an operator request is recorded as
 *   the operator's from that app (`via: "arc-app"`, its key and title), never as the channel the params name.
 * - `gateway/server-methods/exec-approval.ts` and `gateway/server-methods/permission-requests.ts`: `appResolverName`,
 *   so an approval an app resolves is recorded as `<title> (Arc app)`, and `appCannotApproveLimitReset` so an app
 *   cannot approve a limit reset or `operatorOnly` card directly or by typing `/approve`, nor approve operator-only
 *   permission-request cards.
 * - `gateway/server-methods/chat.ts`: also `appCascadeFilter`, so the subagent stop after an app's `chat.abort` stays
 *   in the call's project.
 * - `gateway/server-methods/onboard-device-sign-in.ts`: `appCallerKey`, so an app's device sign-in is its
 *   own starter: it holds its own cap of pending sign-ins and reads only its own, never the operator's or an agent's
 *   (security review of lane O3, finding 3).
 * - `gateway/server-methods/pools.ts`: `appCallerKey`, so pool create, update, and delete log lines name the Arc app
 *   that made the change.
 * - `gateway/server-methods/onboard.ts`: `appCannotRestoreBeforeAccount`, so `onboard.status` never offers
 *   pre-account restore to an Arc app connection.
 * - `arc-live/records/caller.ts`: `appConnectionOf`, so `arc.records.list` answers an app only for its own
 *   project's chats (the installation's own app for the chat's project), before it reads a record repo off the host.
 * - `notifications/web-ui.ts`: `appConnectionOf`, so an Arc app's connection is never counted as a web UI browser
 *   for live browser presence or web alert fan-out.
 * - `backup/reauth.ts`: `isAppClient`, so an Arc app's connection is refused by `verifySignedInAdminBrowser`
 *   when revealing a minted backup code (`backup.export.revealCode` is browser-operator only).
 * - `gateway/workspace-sign-url.ts`: `appConnectionOf`, so `workspace.files.signUrl` and `operator.replyToRequest` /
 *   `operator.inboxThread` enforce project workspace scoping and resolve the app credential's `mintedByDeviceId`
 *   for HMAC signing (failing closed on a revoked or ended device).
 * - `ui-cards/rpc.ts`: `appConnectionOf`, so `ui.cards.get` resolves `readerDeviceId` from the minting device when
 *   an Arc app reads an inbox body card containing signed workspace media.
 *
 * The operator-only judgements, each the existing central answer for its kind of consent, ask `appIsTheOperator`
 * first: yes for an app that acts as the owner, which then passes as the operator's own page does, and no for any
 * other app.
 *
 * - `gateway/server-methods/agent-config-writer.ts`: `isAgentConfigWriter` (and so `isOperatorCaller`: config,
 *   exec approvals, signed requests, `apps.session.*`, `memory_accounts.copy_start`), and `isDirectOwnerOperatorCaller`
 *   (owner operator excluding every app, e.g. `providers.useLimitReset` and `operatorOnly` approval cards).
 * - `gateway/person-driven-connection.ts`: `personDrivenConnection` (sharing, joining, peer pairing, signing).
 * - `gateway/operator-chat-connection.ts`: `isOperatorChatConnection` (a card's answer, its saved values, a Vault
 *   ticket, and the operator's own answer to an operator request, whose turn carries the operator's origin).
 * - `voice/call-starter-origin.ts`: `appSenderFields(...).ownerConnection`, so a Fast voice call an app the operator
 *   opened is the operator's, and any other app's is `api` (T-inside-rule, item 23; A-1125-15).
 * - `gateway/player-one-registrations/flow-run-starter.ts`: `appTurnIsOutside`, so a flow run an app whose turns are
 *   outside starts carries the maker origin `api` (T-inside-rule, item 11).
 * - `gateway/player-one-registrations/flowRuntimeGateway.ts`: `appTurnIsOutside`, so only the operator's own
 *   connection may start a flow run from an explicit artifact.
 *
 * The readers of the fields `appSenderFields` builds:
 *
 * - `agents/session-owner-authority.ts`: `fromApp` makes the turn never the owner's, before the session's stamp.
 * - `auto-reply/templating.ts`: `SenderIsApp`, set only through `appSenderFields`.
 * - `auto-reply/command-auth.ts`: `SenderIsApp` is never the owner nor a command's sender, a wildcard included.
 * - `auto-reply/reply/agent-runner.ts`: `SenderIsApp` never steers into a running turn, which may be the owner's.
 * - `auto-reply/reply/dispatch-acp.ts`, `auto-reply/reply/get-reply-run.ts` and `auto-reply/reply/get-reply.ts`:
 *   `appMessageIsOutside`, so an outside app's turn is never counted as inbound external-channel operator participation.
 * - `auto-reply/reply/dispatch-from-config.ts`: `appMessageIsOutside`, so an outside app's message is never noted as a
 *   person using the install (`infra/person-activity.ts`).
 *
 * A new door is added to this list in the change that adds it: `permissions.guard.test.ts` fails an app check (the
 * mark, `isAppClient`, `fromApp`, `SenderIsApp`) in any file this header does not name.
 */

export {
  APP_ACT_METHODS,
  APP_CREDENTIAL_SCOPES,
  appActsAsOwner,
  appCannotApproveLimitReset,
  appCannotRestoreBeforeAccount,
  appIsTheOperator,
  appIsThisInstallations,
  appScopesAtMint,
} from "./access.js";
export { appHearsEvent } from "./event-fence.js";
export { appCallerKey, appConnectionOf, isAppClient, type AppMarkedClient } from "./identity.js";
export {
  APP_ANSWER_FAILED_METHOD,
  APP_ANSWER_METHODS,
  APP_OPERATOR_PROJECT_METHODS,
  APP_PAGE_WRITE_METHODS,
  APP_RAIL_METHODS,
  APP_SESSION_METHODS,
  APP_SITE_WIDE_CONFIRM_METHOD,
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
  type AppCallProjectOptions,
  type AppProjectLookup,
  type AppProjectScope,
} from "./project-fence.js";
export {
  ARC_APP_SOURCE_CHANNEL,
  appAnswerer,
  appResolverName,
  appInputProvenance,
  appMessageIsOutside,
  appProvenanceMayCommand,
  appSenderFields,
  type AppSenderFields,
  appTurnIsOutside,
  appTurnOrigin,
  isOwnerAppProvenance,
} from "./sender.js";
