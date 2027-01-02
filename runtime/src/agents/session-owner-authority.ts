import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
/**
 * One owner-authority resolver for tool policy, for every ingress.
 *
 * `applyOwnerOnlyToolPolicy` and `createToolsLoadTool` read one boolean --
 * `senderIsOwner` / `registrationSenderIsOwner` -- captured at tool-registration
 * time for a run. Until 0.3.209 each ingress resolved that boolean its own way,
 * off the connection that happened to carry the turn:
 *
 *   - the `agent` RPC took `operator.admin` off the connection and then
 *     inherited the session's `ownerAuthority` stamp, but only when the turn's
 *     provenance was not `external_user` -- and `callGateway`'s own backend
 *     connections default to exactly that classification, so every internal
 *     re-entry that sends a plain message (subagent control, orphan recovery,
 *     ACP spawn, `agent-via-gateway`) silently lost the inheritance;
 *   - `chat.send` never read the stamp at all: its verdict was `operator.admin`
 *     on the connection plus the owner allow-list, and it tags every turn
 *     `external_user` by default.
 *
 * That asymmetry is the 0.3.208 shakedown's first abnormality
 * (planning/oc-cron-owner-only-flip.md): `oc_cron` loaded and served three calls
 * in one session and then answered `owner_only` in the same session, with the
 * same sender and no restart, because a later run resolved a different verdict
 * from a different connection.
 *
 * So owner authority becomes a property of the SESSION, resolved once, exactly
 * as exec elevation is (`exec-elevation-owner.ts`:
 * "one pure function of the config, the agent, and the SESSION's owner identity
 * -- never how the message arrived"). The rule:
 *
 *   | session stamp | connection carries owner | result                  |
 *   | ------------- | ------------------------ | ----------------------- |
 *   | any           | yes                      | owner, `connection`     |
 *   | true          | no                       | owner, `session-stamp`  |
 *   | false/absent  | no                       | not owner, `none`       |
 *
 * The connection arm is checked first so the source names what the turn
 * actually depended on: `session-stamp` means this turn was an owner turn ONLY
 * because the session carries the stamp, which is the fact the flip's
 * instrumentation needed and could not report.
 *
 * What the connection arm is NOT: `operator.write`. A write-scoped client is
 * every platform re-entry and every backend caller, so admitting it would make
 * owner authority a property of being inside the platform. The arm is the
 * tenant's existing verdict -- `operator.admin` on the connection, the owner
 * allow-list identity match the channel path already computes, or a
 * server-granted trusted run authority that is absent from the wire protocol --
 * and only that arm MINTS the stamp (`shouldStampSessionOwnerAuthority`), so a
 * hostile write-scoped client can neither claim owner authority nor create a
 * session that grants it later.
 *
 * `inputProvenance` no longer decides tool policy by default: the
 * `external_user` tag a connection gets merely for being operator-write-scoped
 * is a classification of the transport, not of the sender. An ingress that
 * KNOWS its turn carries an external user's message still says so
 * (`senderIsExternalUser`), and that suppresses the session-stamp arm -- the
 * stamp names the session's owner, and such an ingress has just said the sender
 * is somebody else.
 *
 * A REMOTE PEER IS NEVER THE OWNER, BY EITHER ARM, and that rule lives here
 * because here is the only place every reader of owner authority passes
 * through. `remote_peer` is an authenticated A2A peer on ANOTHER instance
 * (`sessions/input-provenance.ts`), and no fact available in this process
 * speaks for it: the connection carrying such a turn is the runtime's own
 * durable session-input dispatch, and the session's sticky stamp names THIS
 * instance's owner. Suppressing only the session arm would not have been
 * enough either, because the dispatch may legitimately hold a trusted run
 * authority for other reasons; the honest rule is the flat one.
 *
 * It was not flat before, and the hole was reachable. The `agent` RPC
 * suppressed the stamp on `kind === "external_user"` alone, and `remote_peer`
 * is deliberately a fourth kind rather than a reuse of that one -- so a peer's
 * turn into a session that had ever been stamped resolved `isOwner: true`,
 * `source: "session-stamp"`, and was handed the owner-only tools. Three
 * docstrings stated the opposite as a guarantee. Found by the independent
 * review of A2A section 02 chunk B, 2026-09-20.
 *
 * ONE EXCEPTION, AND IT IS THE OPERATOR'S OWN CHOICE: a coding harness the
 * operator connected over MCP and let act for them (`mcp.owner`). It rides the
 * same `remote_peer` door, and is the owner, source `delegated`, only when the
 * ingress has looked its key up and found it live with that scope. That is a
 * fact about the operator's own key on this instance, not anything a peer on
 * another one can say, and the arm checks the harness's channel so no A2A
 * turn can reach it.
 *
 * AND ONE TURN AT A TIME, IN A CHAT ANOTHER INSTANCE OPENED: the owner's own
 * message there (`owner-turn`). The owner writes privately in a shared chat
 * through `deliverA2aHostedOwnerSessionInput`; when the person wrote it on an
 * owner-bearing connection, the gateway stamps THAT QUEUED MESSAGE with the
 * proof (`hasTrustedOwnerTurnAuthorization`), and the turn it starts is the
 * owner's. Never the session: the sticky stamp is not minted, because a guest
 * writes in the same chat and a platform re-entry there must not inherit it.
 * The run that turn starts accepts no other message mid-turn
 * (`pi-embedded-runner/runs.ts`), so a guest's words never reach a model
 * holding the owner's tools; the owner's message that JOINS a turn already
 * running joins it without the authority, as any message does.
 *
 * A HELPER THE OPERATOR'S OWN TURN STARTS is stamped at its start, in-process
 * (`helper-owner-authority.ts`): only from a run that is the owner by the
 * connection or the stamp and whose origin is inside, so the flag is carried to
 * everything the operator's turn starts and to nothing else's.
 *
 * Fails closed: no stamp and no owner-bearing connection is `none`, and a run
 * that resolved `none` gets the owner-only tools stripped exactly as before.
 */
import type { InputProvenanceKind } from "../sessions/input-provenance.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { MCP_HARNESS_CHANNEL } from "../sessions/remote-author.js";
import { isA2aSessionKeyShape } from "../sessions/session-key-utils.js";

/**
 * Which arm made this turn an owner turn, for the run's log line. `delegated`
 * is a harness acting for the operator under the owner switch (below);
 * `owner-turn` is the owner's own queued message in a chat another instance
 * opened, for its one turn.
 */
export type SessionOwnerAuthoritySource =
  | "connection"
  | "session-stamp"
  | "delegated"
  | "owner-turn"
  | "queued-owner"
  | "none";

export type SessionOwnerAuthority = {
  isOwner: boolean;
  source: SessionOwnerAuthoritySource;
};

/**
 * What the connection carrying this turn says about its sender. Every field is
 * server-side: scopes are granted by the gateway at connect, the allow-list
 * verdict is the tenant's own, and the trusted run authority is an internal
 * permission absent from the wire protocol. Nothing here is wire-settable.
 */
export type SessionOwnerAuthorityConnection = {
  /** Operator scopes granted to the connection. Only `operator.admin` counts. */
  scopes?: readonly string[] | null;
  /**
   * The tenant's owner verdict for this turn's sender -- the `commands.ownerAllowFrom`
   * identity match (or its wildcard) the channel path already resolves. Absent
   * on ingresses that have no sender identity to judge.
   */
  senderIsOwner?: boolean;
  /** A trusted run authority the gateway granted this run (cron owner runs). */
  trustedRunAuthority?: boolean;
  /**
   * The connection is an Arc app's own (`client.internal.app`, set at connect from its credential). An app acts as
   * the person, but its message is never the owner's: not by the connection and not by the session's stamp, so it
   * cannot reach the owner-only tools or `/approve`, `/config`, `/exec` (the design review of 21 Nov 2026).
   */
  fromApp?: boolean;
  /**
   * The connection is an Arc app's that acts as the owner (`appActsAsOwner`, `apps/permissions/access.ts`): this
   * installation's own apps, whose chat is the operator talking, as their UI is (Frank, 24 Nov 2026). It carries owner
   * authority as the UI connection does. Set only from the connection's server-side mark (`appSenderFields`).
   */
  ownerApp?: boolean;
  /**
   * The connection is an external software caller authenticated through the platform-caller seam
   * (`client.internal.platformCaller`, D-1126). Software is never the owner: not by the connection, not by
   * `ownerTurnAuthorized`, and not by the session's stamp (`platformCallerSenderFields`).
   */
  fromSoftware?: boolean;
};

/**
 * True when the connection itself carries owner authority. `operator.write` is
 * deliberately absent: it is the scope every internal re-entry holds.
 */
export function connectionCarriesOwnerAuthority(connection?: SessionOwnerAuthorityConnection): boolean {
  if (!connection || connection.fromApp === true || connection.fromSoftware === true) {
    return false;
  }
  const scopes = Array.isArray(connection.scopes) ? connection.scopes : [];
  return (
    scopes.includes(ADMIN_SCOPE) ||
    connection.ownerApp === true ||
    connection.senderIsOwner === true ||
    connection.trustedRunAuthority === true
  );
}

/**
 * The one resolver. Every ingress that registers tools for a run reads its
 * owner authority from here: `chat.send`, the `agent` RPC (and with it every
 * internal re-entry that dispatches through `callGateway`), announce turns,
 * system-entry turns and channel ingress.
 */
export function resolveSessionOwnerAuthority(params: {
  /** `SessionEntry.ownerAuthority` for the session this turn runs in. */
  sessionOwnerAuthority?: boolean;
  connection?: SessionOwnerAuthorityConnection;
  /**
   * The ingress states that this turn carries an external user's message, not
   * the session owner's. A DEFAULT classification is not that statement.
   */
  senderIsExternalUser?: boolean;
  /**
   * The provenance kind the ingress DECLARED for this turn's input, when it
   * declared one. A default classification is not a declaration, and an
   * ingress with nothing to say passes nothing.
   */
  senderProvenanceKind?: InputProvenanceKind;
  /** The `sourceChannel` the ingress declared with that kind. */
  senderSourceChannel?: string;
  /**
   * The origin the runtime stamped on the message. One a trusted contact wrote (`trusted`) is never the owner's, by
   * any arm: it is delivered into the owner's own chat, whose stamp names the owner and not the person writing.
   */
  senderOrigin?: MessageOrigin;
  /**
   * The ingress looked the turn's harness key up and found it live with the
   * owner switch (`gateway/mcp-owner-delegation.ts`). A fact, computed outside
   * this pure function; only a harness turn is ever given it.
   */
  mcpOwnerDelegationLive?: boolean;
  /**
   * The durable queue dispatched the owner's own message in a chat another
   * instance opened, and its row carries the gateway's proof that the person
   * wrote it on an owner-bearing connection. A fact the `agent` method reads
   * off the dispatch; never a caller's declaration.
   */
  ownerTurnAuthorized?: boolean;
  /** Durable queue dispatch of a primary-owner message (`primaryOperatorQueued`); never stamps the session. */
  queuedOwnerAuthorized?: boolean;
  /**
   * Owner authority is withheld for this turn (e.g. a waking `acp-progress`
   * harness notice, or a timer/scheduled job created from one): the turn stays
   * inside for ordinary inside tools, but never receives owner-only rights
   * regardless of the session's stored `ownerAuthority` stamp.
   */
  ownerAuthorityWithheld?: boolean;
  /** Session key for the turn, when known. */
  sessionKey?: string;
  /** Whether the session is a hosted conversation chat. */
  hostedChat?: boolean;
}): SessionOwnerAuthority {
  if (params.senderOrigin === "trusted" || params.ownerAuthorityWithheld === true) {
    return { isOwner: false, source: "none" };
  }
  if (senderIsRemotePeer(params.senderProvenanceKind)) {
    // THE ONE ARM BEFORE THE REFUSAL: a coding harness the operator connected
    // and let act for them (`mcp.owner`, private-repo/1p/plans/easy-mcp/PLAN.md "Owner
    // switch"). It arrives on the same `remote_peer` door as a connected
    // instance, and it is told apart by its channel, which the door asserts
    // together with the harness's own peer id namespace
    // (`gateway/session-input-runtime.ts`), so an A2A peer never reaches this
    // arm whatever its author says. `delegated` never mints the session's
    // stamp (`shouldStampSessionOwnerAuthority`): the authority is the key's,
    // and it ends when the key does.
    if (senderIsMcpHarness(params.senderSourceChannel) && params.mcpOwnerDelegationLive === true) {
      return { isOwner: true, source: "delegated" };
    }
    return { isOwner: false, source: "none" };
  }
  // An app's or software caller's turn, before `ownerTurnAuthorized`, connection scopes, or the session's stamp
  // can lend it the owner's authority.
  if (params.connection?.fromApp === true || params.connection?.fromSoftware === true) {
    return { isOwner: false, source: "none" };
  }
  // Before the connection arm, so this turn can never be the one that mints
  // the session's stamp, whatever connection carried it.
  if (params.ownerTurnAuthorized === true) {
    return { isOwner: true, source: "owner-turn" };
  }
  if (connectionCarriesOwnerAuthority(params.connection)) {
    return { isOwner: true, source: "connection" };
  }
  const isHostedChat = params.hostedChat === true || isA2aSessionKeyShape(params.sessionKey);
  if (!isHostedChat && params.queuedOwnerAuthorized === true && params.senderIsExternalUser !== true) {
    return { isOwner: true, source: "queued-owner" };
  }
  if (!isHostedChat && params.sessionOwnerAuthority === true && params.senderIsExternalUser !== true) {
    return { isOwner: true, source: "session-stamp" };
  }
  return { isOwner: false, source: "none" };
}

/**
 * Is this turn's sender an authenticated peer on another instance?
 *
 * Exported so a reader looking for "why is this run not the owner" finds the
 * rule as a named fact rather than a string comparison inside the resolver,
 * and so a test can pin it without reaching for a session.
 */
export function senderIsRemotePeer(kind: InputProvenanceKind | undefined): boolean {
  return kind === "remote_peer";
}

/** Is this peer turn's channel a harness's? Only ever asked of a `remote_peer` turn. */
export function senderIsMcpHarness(sourceChannel: string | undefined): boolean {
  return sourceChannel === MCP_HARNESS_CHANNEL;
}

/**
 * Whether this turn may mint the session's sticky owner-authority stamp. Only
 * the connection arm may: recording an authority the session already has is a
 * no-op, and granting one needs the trustworthy boundary. This is what keeps a
 * write-scoped client from creating an owner session it can come back to.
 */
export function shouldStampSessionOwnerAuthority(authority: SessionOwnerAuthority): boolean {
  return authority.source === "connection";
}
