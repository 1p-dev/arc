/**
 * The whole A2A operator surface, named once, before any of it is built.
 *
 * Three things a caller needs and cannot infer from the handlers: what the RPC
 * methods are called, what the management tool may and may not do, and what
 * shape the three pairing cards carry. A separate lane builds the UI against
 * this file while the runtime side is written, so it is a contract rather than
 * a summary: the names here are the names.
 *
 * The schemas are `../gateway/protocol/schema/a2a.ts`. Nothing is registered
 * yet -- the gateway's advertised-method list is asserted to equal the
 * registered handlers exactly, so a name joins it when its handler does.
 *
 * THE LINE THAT SHAPES ALL OF IT. A pairing code is read by a person, typed by
 * a person, and agreed by BOTH of them. Three methods sit on that act --
 * `a2a.pair.code`, `a2a.pair.approve` and `a2a.pair.claim` -- and all three are
 * refused to a model-driven caller whatever scopes its session holds
 * (`pairing/authz.ts`). Everything else is management, open to an agent under
 * local authority, and safe to render in a card.
 */

import type { A2aGrantDirection } from "../canon/a2a-grant-state.js";

// ---------------------------------------------------------------------------
// RPC method names
// ---------------------------------------------------------------------------

/**
 * Named after `device.pair.*`, which is the closest existing surface and the
 * one an operator has already learned: a family, a noun, a verb.
 *
 * `a2a.publish` and `a2a.unpublish` are two segments rather than three because
 * the verb IS the operation, the way `agent.create` and `agent.delete` are.
 */
export const A2A_RPC_METHODS = {
  /** Offer one of this instance's own agents at an A2A URL. */
  publish: "a2a.publish",
  /**
   * Look at the card behind a pasted share link, before asking for access.
   *
   * The importing instance's RUNTIME does the fetching, through the outbound
   * destination guard, and hands back a native card with a LOCAL path for the
   * picture. Management, not confirmation: it discloses nothing and grants
   * nothing, and the page calls it the moment a link is pasted.
   */
  sharePreview: "a2a.share.preview",
  /** Revoke every live export grant for a publication. The row stays. */
  unpublish: "a2a.unpublish",
  /** What this instance offers, and what it knows a peer offers. */
  publicationList: "a2a.publication.list",

  /** Start a request from a URL the other person sent. Returns no code. */
  pairRequest: "a2a.pair.request",
  /** The code for one of OUR outgoing requests. A person only. */
  pairCode: "a2a.pair.code",
  /** Ask the peer whether a human approved. Reports; imports nothing. */
  pairPoll: "a2a.pair.poll",
  /** Finish the import once OUR person has confirmed the code was accepted. A person only. */
  pairClaim: "a2a.pair.claim",
  /** Pending requests, either direction, without their secrets. */
  pairList: "a2a.pair.list",
  /** One pending request with its peer and publication resolved. */
  pairGet: "a2a.pair.get",
  /** Approve an incoming request with a typed code. A person only. */
  pairApprove: "a2a.pair.approve",
  /** Drop an incoming request without granting anything. */
  pairReject: "a2a.pair.reject",

  /** Paired peers and every grant, live or ended. */
  peerList: "a2a.peer.list",
  /** End one grant. Terminal and idempotent. */
  grantRevoke: "a2a.grant.revoke",
  /** Imported agents, each with whether it may currently be dispatched. */
  importedList: "a2a.imported.list",
  /** Take a roster row away. Separate from revoking its grant. */
  importedRemove: "a2a.imported.remove",
  /**
   * Fetch an imported agent's card again: the name, the description, the face.
   *
   * ON DEMAND, and there is deliberately no periodic version. The picture is
   * imported and KEPT (operator ruling, 2026-09-20), so a background refresh
   * would let a face change after the person who approved it stopped looking.
   * Somebody asking for it is the whole authorisation.
   *
   * It answers with the card either way. `fetched: false` means the other
   * installation could not be reached, which is a fact about right now rather
   * than a failure: what is on the row stays, and the page says so.
   */
  importedRefresh: "a2a.imported.refresh",

  /**
   * THE SECOND ADMISSION CLASS. A sandboxed agent open to anyone, with no
   * pairing, no signature and no caller identity.
   *
   * `create` opens it and hands back the address once. `update` changes the
   * terms; `suspend` stops it admitting and keeps its conversations; `resume`
   * puts it back after asking the eligibility question afresh; `rotate` gives it
   * a new address and ends every conversation the old one carried; `close`
   * revokes the grant terminally and takes the row away. `list` is what the page
   * reads, and it carries no token.
   *
   * `confirm` EXISTS FOR ONE INSTANCE SETTING. With
   * `a2a.open.requireConfirmation` on, `create` leaves a `pending` proposal and
   * this is the person's click. With it off, which is the default and the
   * operator's ruling, nothing ever creates a pending row and this method is
   * unreachable in practice.
   *
   * IT WAS CALLED `a2a.open.prepare`. The name described a call that could not
   * open anything, and it now opens a link to the whole internet; a method name
   * that lies about that is the expensive kind of lie.
   */
  openCreate: "a2a.open.create",
  openConfirm: "a2a.open.confirm",
  openUpdate: "a2a.open.update",
  openList: "a2a.open.list",
  openSuspend: "a2a.open.suspend",
  openResume: "a2a.open.resume",
  openRotate: "a2a.open.rotate",
  openClose: "a2a.open.close",
} as const;

export type A2aRpcMethod = (typeof A2A_RPC_METHODS)[keyof typeof A2A_RPC_METHODS];

/**
 * The three methods a model-driven caller may never reach.
 *
 * Stated as data so the tool, the handlers and their tests compare against one
 * list rather than three copies of a judgement.
 *
 * `pairClaim` JOINED THEM, and it is the finding that closed section 01's
 * chunk D. It used to be management, and the page called it on a five-second
 * beat, so the requester's import was completed by a machine on the peer's
 * unsigned word: an attacker who simply owned the URL the person was given
 * answered the request with its own keys and the poll with `approved`, and the
 * agent landed in the roster while the person was still reading the code out.
 * No cryptography fixes that, because in that attack the attacker IS the
 * Diffie-Hellman counterpart and knows everything the honest owner would. RFC
 * 6189 section 7 requires the short string to be compared at BOTH ends and
 * `m.sas.v1` will not proceed until both users confirm; this is the second
 * comparison. `pairPoll` reports the peer's answer and is left to the page's
 * beat, because reporting is not importing.
 */
export const A2A_HUMAN_ONLY_RPC_METHODS: readonly A2aRpcMethod[] = [
  A2A_RPC_METHODS.pairCode,
  A2A_RPC_METHODS.pairApprove,
  A2A_RPC_METHODS.pairClaim,
  A2A_RPC_METHODS.openConfirm,
];

/**
 * AND `openConfirm`, WHICH IS THE CLICK ITSELF AND NOTHING ELSE.
 *
 * THREE OPEN METHODS LEFT THIS LIST on the operator's ruling of 2026-09-20.
 * `openUpdate`, `openResume` and `openRotate` were here under a rule -- anything
 * that admits the public or raises what it may spend is a person's -- and the
 * ruling overruled the rule in both halves: "the sandboxed public share must not
 * need approval", and a limit is now something an operator chose rather than
 * something the platform imposed, so raising one is not the lever it was. An
 * agent that can open a link can change its terms, stop it, start it again,
 * rotate its address and close it.
 *
 * `openConfirm` STAYS, because it is not a capability: it is the click, and it
 * exists only for an instance that set `a2a.open.requireConfirmation`. An
 * operator who asks for the click back gets one that an agent cannot press,
 * which is the whole of what they asked for. On any instance with the setting
 * off, nothing creates a `pending` row, so the method is unreachable and the
 * entry costs nothing.
 *
 * `openCreate`, `openList`, `openSuspend` and `openClose` were never here.
 */
export function isHumanOnlyA2aRpcMethod(method: string): boolean {
  return (A2A_HUMAN_ONLY_RPC_METHODS as readonly string[]).includes(method);
}

// ---------------------------------------------------------------------------
// The management tool
// ---------------------------------------------------------------------------

/**
 * One tool, unprefixed per the tool-naming rule, with an action argument.
 *
 * It opens, lists, inspects, manages and revokes. It has no action that reads a
 * pairing code and no action that confirms one, and that is a property of the
 * ARGUMENT UNION rather than a check inside the handler: an action that does not
 * exist cannot be called by a model that has been argued into trying.
 *
 * THE FIVE `open_` ACTIONS ARE PREFIXED AND THE OTHER EIGHT ARE NOT. An open
 * link and a paired grant are two different things that end in similar words --
 * `close` a link, `revoke` a grant, `unpublish` a publication -- and a model
 * choosing the wrong one ends the wrong access. The prefix is the cheapest way
 * to make that impossible to confuse, and it is worth the asymmetry.
 */
export const A2A_MANAGEMENT_TOOL_NAME = "a2a_connections";

export const A2A_MANAGEMENT_TOOL_ACTIONS = [
  /** Peers, publications, grants and pending requests, all without secrets. */
  "list",
  /** One connection or request in full. */
  "inspect",
  /** Offer a local agent. */
  "publish",
  /** Stop offering it, revoking its live grants. */
  "unpublish",
  /**
   * Start an outgoing request from a URL its operator gave it. The tool gets a
   * request id back and is told, in the response, to send its operator to the
   * connections page for the code -- it cannot read the code itself.
   */
  "request",
  /** End one grant. */
  "revoke",
  /** Take an imported roster row away. */
  "forget",
  /**
   * Open a sandboxed agent to anyone, and get the address back once.
   *
   * The second admission class, in one step and with no approval: the operator's
   * ruling of 2026-09-20 is that "the sandboxed public share must not need
   * approval ... it's for things like website chats, or 3rd party systems that
   * need a chat bot". The answer carries the address exactly once, for the agent
   * to hand to its operator or put where it was going, and the operator is told
   * separately in their own chat.
   *
   * What still refuses is an agent that is not sandboxed, which is the
   * eligibility question and not an authority one.
   */
  "open",
  /** Change an open link's limits, its origin allowlist or its visitor notice. */
  "open_update",
  /** Stop an open link admitting anybody, keeping its conversations. */
  "open_suspend",
  /** Let it admit again, if its agent is still sandboxed. */
  "open_resume",
  /** Give it a new address and end every conversation the old one carried. */
  "open_rotate",
  /** End it for good: the grant is revoked and the row is taken away. */
  "open_close",
] as const;

export type A2aManagementToolAction = (typeof A2A_MANAGEMENT_TOOL_ACTIONS)[number];

export type A2aManagementToolArgs = {
  action: A2aManagementToolAction;
  /** `publish`: a locally registered agent id. */
  agentId?: string;
  /**
   * `publish`: a short description for the people this link is sent to.
   *
   * Authored for the share. There is deliberately no argument meaning "use the
   * agent's own description": what an agent is configured to be is the internal
   * fact the operator's ruling of 2026-09-20 keeps off a public card.
   */
  description?: string;
  /** `publish`: mint a new link, so the one already given out stops working. */
  newLink?: boolean;
  /** `unpublish`, `inspect`: a publication. */
  publicationId?: string;
  /** `request`: the URL the other person sent. */
  url?: string;
  /** `request`: our own name for the peer. */
  label?: string;
  /** `revoke`: which grant. */
  grantId?: string;
  /** `forget`: which roster row. */
  localAgentId?: string;
  /** `inspect`: a pending request. */
  requestId?: string;
  /**
   * `open`, `open_update`: turns a day this link may spend, or null for none.
   *
   * ASK THE OPERATOR BEFORE SETTING ANY OF THESE THREE. They are the limits the
   * operator's ruling makes a choice rather than a default -- "imagine a
   * customer gets cut off because of an arbitrrary limit during a sales call!"
   * -- and omitting one leaves it off, which is what an operator who has not
   * been asked has not agreed to either way.
   */
  dailyAllowance?: number | null;
  /** `open`, `open_update`: turns one conversation may take, or null for none. */
  turnsPerConversation?: number | null;
  /** `open`, `open_update`: days a visitor's chat is kept, or null to keep it. */
  retentionDays?: number | null;
  /** `open`, `open_update`: web origins a browser may reach it from. Empty means any. */
  originAllowlist?: string[];
  /** `open`, `open_update`: one line the operator's visitors see when a guard refuses them. */
  visitorNotice?: string;
};

/**
 * The refusal an agent gets if it asks for what only a person may do.
 *
 * A tool refusal is a routing decision because a model reads it
 * (`dev-skills/router-coding`), so it says what to do next rather than only
 * that the answer is no.
 */
export const A2A_TOOL_HUMAN_ONLY_REFUSAL =
  "a2a_human_confirmation_required: reading a pairing code out, entering one, and confirming that the other " +
  "person accepted it are all things the person has to do. " +
  "Tell them to open Connections in Easy; the code, the approve button and the finish button are there.";

// ---------------------------------------------------------------------------
// The pairing wire
// ---------------------------------------------------------------------------

/**
 * The version every pairing body and reply carries.
 *
 * Instances upgrade independently, and the pairing wire had NO version at all:
 * an old requester omitting a field a new owner requires was a `malformed_body`
 * with no hint which field, a new requester's extra field was silently ignored
 * by an old owner -- so a new REQUIRED field was a silent downgrade -- and a
 * reply missing a field threw out of the RPC rather than refusing. The
 * independent review of chunks B and C tabulated it.
 *
 * One integer, refused when it is not this one, with a token that says so.
 * Adding it is free exactly once, which is now: nothing has paired outside a
 * test. A version this side does not know is not a negotiation, because there
 * is nothing yet to negotiate WITH; when there is, this is where the range
 * goes.
 *
 * VERSION 2 is the short authenticated string: the requester commits to an
 * ephemeral key instead of to a code it minted, the reply carries the owner's
 * ephemeral key, a third call reveals, and both sides DERIVE the code from a
 * transcript carrying both long-term keys. Version 1 pairings cannot complete
 * against a version 2 instance and are refused by name, which is what the
 * integer is for.
 *
 * VERSION 3 is the unguessable share link. The signed request, reveal and
 * status bodies carry a `shareToken` where they carried a `hostAgentId`, and
 * the transcript the spoken code is derived from binds BOTH the token and the
 * host's own agent id. That is a change of meaning in signed fields, which is
 * exactly what this integer exists to stop being silent: a version 2 body
 * naming an agent id would be read by a version 3 owner as a request with no
 * token at all, and the two people would derive different codes for reasons
 * neither could see. So the integer moved, the SAS derivation label moved with
 * it (`pairing/sas.ts`), and an instance on either side of the change is
 * refused by name rather than failing in the middle.
 */
export const A2A_PAIRING_WIRE_VERSION = 3;

/** What a peer is told when its pairing wire is not this one. */
export const A2A_UNSUPPORTED_WIRE_VERSION = "unsupported_wire_version";

export function isSupportedA2aPairingWireVersion(value: unknown): boolean {
  return value === A2A_PAIRING_WIRE_VERSION;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Why an imported agent is registered and still cannot be sent work.
 *
 * Tokens rather than sentences because three readers need the same answer: the
 * roster, the management tool and the Connections page. A machine token is what
 * they can agree on; the wording around it is each one's own.
 */
export const A2A_TARGET_UNAVAILABLE_REASONS = {
  /** A person on the owning side ended the grant. */
  grantRevoked: "grant_revoked",
  /** The grant exists and is not yet usable. */
  grantPending: "grant_pending",
  /** Nothing on this instance can carry the work. See below. */
  noTransport: "no_transport",
} as const;

export type A2aTargetUnavailableReason =
  (typeof A2A_TARGET_UNAVAILABLE_REASONS)[keyof typeof A2A_TARGET_UNAVAILABLE_REASONS];

/**
 * Whether work can actually be sent to a peer from this instance.
 *
 * TRUE since section 02 chunk B: the SDK transport carries a turn out, the
 * protocol route admits a peer's first message, and the host agent's answer
 * comes back on the same exchange. It was flipped in the commit that proved a
 * message crossing between two real instances, not in the one that built the
 * parts, because this line is the moment the product starts CLAIMING an
 * imported agent is reachable -- the roster stops saying `no_transport` and the
 * Connections page changes its words.
 *
 * IT IS NOT ENOUGH ON ITS OWN, and that is why it did not become `true`.
 * `getA2aTransport()` is the runtime fact that something in THIS process is
 * bound, and `dispatch/remote-execution.ts` asks both, so a process that never
 * installed the routes still refuses with `no_transport` truthfully.
 *
 * ONE OWNER. Typed `boolean` rather than `true` on purpose: the branches that
 * read it must stay live code and not be narrowed away.
 */
export const A2A_REMOTE_DISPATCH_AVAILABLE: boolean = true;

/**
 * Every reason a roster row can give for not being dispatchable.
 *
 * The three above, plus the ones that mean the chain behind a registration is
 * broken: an `a2a` entry with no mapping, or a mapping whose grant,
 * publication or peer has gone. Those rows are still shown, because hiding one
 * loses the only thing that tells an operator to clean it up, and they are
 * never dispatchable.
 */
export const A2A_IMPORT_UNAVAILABLE_REASONS = [
  ...Object.values(A2A_TARGET_UNAVAILABLE_REASONS),
  "not_imported",
  "unmapped",
  "unknown_grant",
  "unknown_publication",
  "unknown_peer",
] as const;

export type A2aImportUnavailableReason = (typeof A2A_IMPORT_UNAVAILABLE_REASONS)[number];

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * Every token an operator RPC can put in `error.details.reason`.
 *
 * The page needs to branch on the refusal and cannot: `error.code` is
 * INVALID_REQUEST for all of them, so the only thing that distinguishes "wrong
 * code, try again" from "your sign-in does not allow this" is this token. It
 * rides in `details.reason` and is repeated in the message, which stays a
 * sentence for a log and a CLI.
 *
 * Gathered from the failure unions in `../a2a/pairing/*`, and pinned against
 * them by `contract.ui-parity.test.ts` at the other end: what is missing here
 * is a refusal no page can explain.
 */
export const A2A_OPERATOR_REFUSAL_REASONS = [
  /** A person without the scope, or a role that does not carry it. */
  "missing_scope",
  /** An agent asked for what only a person may do. */
  "human_confirmation_required",
  /** No such live request: never existed, expired, or out of attempts. */
  "unknown_request",
  "invalid_code",
  "too_many_attempts",
  "already_granted",
  "already_requested",
  "expired",
  /** The other instance could not be reached, or refused. Its words are in `detail`. */
  "peer_refused",
  /**
   * The key the peer answers with is not the one it answered the request with.
   *
   * Its own token rather than a `peer_refused` detail because it is the one
   * refusal on this surface that means somebody may be in the middle, and the
   * page has to say so rather than "they turned it down".
   */
  "peer_key_changed",
  "bad_url",
  "self_peer",
  "unknown_agent",
  "imported_agent",
  /** The project named on a publish is not one this instance has. */
  "unknown_project",
  /** The name or description on a publish is not text this instance will show. */
  "invalid_profile",
  "no_origin",
  "unknown_publication",
  "not_local",
  "not_imported",
  "unknown_grant",
  /** This instance cannot read its own key, so it cannot pair with anything. */
  "identity_unavailable",
  /** Only a sandboxed agent may be opened to anyone. */
  "not_sandboxed",
  /** This publication already has a public link. */
  "already_open",
  /** There is no public link here, or it is not in the state this needs. */
  "not_open",
  /** A cap, an origin or the visitor notice was not something a person could type. */
  "invalid_settings",
] as const;

export type A2aOperatorRefusalReason = (typeof A2A_OPERATOR_REFUSAL_REASONS)[number];

// ---------------------------------------------------------------------------
// Card data
// ---------------------------------------------------------------------------

/**
 * What the three `a2a-pair-*` system entries carry in `data`.
 *
 * Safe facts and ids only. The code is never here: a transcript is a model path
 * and `docs/access.md` requires the secret to move through authenticated UI
 * calls. The UI resolves everything else from the id.
 */
/**
 * The share card's safe facts, as a chat card carries them.
 *
 * ALREADY DISCLOSED, BOTH OF THEM. The name is the one on the roster and on the
 * Connections page, and the path is a local one this instance already serves to
 * this operator's browser. Carrying them on the card lets the three pairing
 * notices use the same component every other surface uses, instead of a chat
 * card doing its own lookup or showing a nameless row.
 *
 * Absent on an older entry, and on one written before a profile arrived, which
 * the component renders as the neutral card.
 */
export type A2aPairCardProfile = {
  displayName: string;
  /** A path on THIS instance, beginning with a slash. Never a peer's URL. */
  avatarPath?: string;
};

export type A2aPairRequestedCardData = {
  requestId: string;
  direction: A2aGrantDirection;
  profile?: A2aPairCardProfile;
};

export type A2aPairApprovedCardData = {
  grantId: string;
  direction: A2aGrantDirection;
  profile?: A2aPairCardProfile;
};

export type A2aPairRevokedCardData = {
  grantId: string;
  direction: A2aGrantDirection;
  profile?: A2aPairCardProfile;
};

export type A2aPairCardData = A2aPairRequestedCardData | A2aPairApprovedCardData | A2aPairRevokedCardData;

/** The system-entry types these cards are written as. One owner for the trio. */
export const A2A_PAIR_CARD_TYPES = {
  requested: "a2a-pair-requested",
  approved: "a2a-pair-approved",
  revoked: "a2a-pair-revoked",
} as const;
