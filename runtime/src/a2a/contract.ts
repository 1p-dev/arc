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
 * THE LINE THAT SHAPES ALL OF IT. A pairing code is ENTERED by a person, on
 * the instance that owns the agent, and by nobody else. One method sits on that
 * act -- `a2a.pair.approve` -- and it is refused to a model-driven caller
 * whatever scopes its session holds (`pairing/authz.ts`). Everything else is
 * management, open to an agent under local authority: publishing, asking,
 * showing the code for a request THIS instance made, and finishing the import
 * once the other side has approved (operator ruling, 2026-09-21: "the only
 * thing they cant do is enter the code").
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
  /** The code for one of OUR outgoing requests. Never an incoming one's. */
  pairCode: "a2a.pair.code",
  /** Ask the peer whether a human approved. Reports; imports nothing. */
  pairPoll: "a2a.pair.poll",
  /** Finish the import once the other side has approved. Asks the peer again; imports nothing on `pending`. */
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
  /**
   * This instance's own name for a connection, or null to clear it. Stays
   * here: the other side never sees it.
   */
  peerRename: "a2a.peer.rename",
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

  /**
   * THE TEAM ROOM'S DOOR. An invitation for another connection to join one
   * hosted chat, so one chat holds several conversations.
   *
   * `create` answers the link ONCE: the row keeps the token's digest and never
   * the token, so a lost link is replaced by a new invite. `list` carries no
   * token. `revoke` is terminal. An invite grants nothing by itself: a join is
   * admitted only on a live grant of the same publication
   * (`invites/invites.ts`), so it places an already granted conversation in
   * this chat and never gives anybody the agent.
   */
  chatInviteCreate: "a2a.chat.invite.create",
  chatInviteList: "a2a.chat.invite.list",
  chatInviteRevoke: "a2a.chat.invite.revoke",
  /**
   * The other end of an invite: join a chat another installation hosts, over a
   * grant this installation already holds for its agent. Opens a NEW direct
   * chat with that imported agent, placed in the host's chat, or refuses with
   * the reason and makes nothing (`invites/join.ts`).
   */
  chatJoin: "a2a.chat.join",
} as const;

export type A2aRpcMethod = (typeof A2A_RPC_METHODS)[keyof typeof A2A_RPC_METHODS];

/**
 * The methods a model-driven caller may never reach.
 *
 * Stated as data so the tool, the handlers and their tests compare against one
 * list rather than three copies of a judgement.
 *
 * `pairApprove` IS THE WHOLE OF THE PAIRING HALF, on the operator's ruling of
 * 2026-09-21: "we dont need to have the agents not able to do the sharing
 * process, the only thing they cant do is enter the code - that's the ONLY
 * stage that requires a manual step". Each side does one thing by hand: one
 * person gives their side the link, the other enters the code on their own
 * Connections page. Entering it is the act that admits another instance to an
 * agent here, so it stays with the person who owns that agent.
 *
 * `pairCode` AND `pairClaim` LEFT THIS LIST WITH THAT RULING. Reading the code
 * is safe for an agent because of whose it is: this instance minted it, it is
 * readable only for a request THIS instance made, it is single-use and
 * short-lived, and there is nowhere an agent can enter it (the owner's side
 * takes it from a person and from nobody else).
 *
 * WHAT THAT RULING GAVE UP, AND PAIRING WIRE 4 GAVE BACK. `pairClaim` had been
 * a person's because it was the second comparison RFC 6189 section 7 asks for,
 * and for a day an agent that claimed was acting on the peer's unsigned
 * `approved`: a link that led to somebody else's origin could land THAT
 * origin's agent in the roster with no code entered anywhere, and what stood
 * against it was the tool's wording. Under wire 4 an `approved` is not reported
 * and nothing is imported until the answer carries a proof of knowledge of the
 * secret this instance minted, over a transcript naming both identity keys as
 * this side sees them (`pairing/proof.ts`). A forged link never learns the
 * secret, so it cannot complete, WHOEVER presses finish: a person, the page on
 * its poll, or an agent. `pairClaim` by an agent is safe by construction.
 *
 * `pairCode` STAYS OFF THIS LIST. An agent may read the code, so the tool's words carry the rule: the code goes to the agent's own person and nowhere else
 * (`planning/a2a-agent-sharing/docs/pairing-security.md`, "What it guarantees,
 * and the known limit").
 */
export const A2A_HUMAN_ONLY_RPC_METHODS: readonly A2aRpcMethod[] = [
  A2A_RPC_METHODS.pairApprove,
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
 * It opens, lists, inspects, manages and revokes, asks for access, shows the
 * code for a request this instance made, and finishes the import. It has no
 * action that ENTERS a code and no argument that carries one, and that is a
 * property of the ARGUMENT UNION rather than a check inside the handler: an
 * action that does not exist cannot be called by a model that has been argued
 * into trying.
 *
 * THE FIVE `open_` ACTIONS ARE PREFIXED AND THE OTHERS ARE NOT. An open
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
   * Start an outgoing request from a URL its operator gave it. The answer
   * carries the request id and the code, for the agent to show its person.
   */
  "request",
  /**
   * The code for a request THIS instance made, to show the person in the chat.
   *
   * Outgoing only, and by construction as well as by check: the owner's row for
   * an incoming request holds a salted hash, so there is no code there to read.
   * A pure read: it moves neither the expiry nor the owner's count of wrong
   * guesses.
   */
  "code",
  /**
   * Finish the import once the other side has entered the code. It asks their
   * instance again and answers "not yet" until they have.
   */
  "claim",
  /** End one grant. */
  "revoke",
  /** Take an imported roster row away. */
  "forget",
  /**
   * This instance's own name for a connection, or clear it. The same function
   * as `a2a.peer.rename`, and the name never leaves this instance.
   */
  "rename",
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
  /**
   * Invite another connection into THIS hosted chat, and get the link back once.
   *
   * Only in a chat another installation started with an agent
   * published here. The link opens nothing by itself: whoever uses it must
   * already hold a live grant for this agent.
   */
  "invite",
  /**
   * Join a chat another installation hosts, from a link it gave: the chat this
   * call is made in joins it, over a grant this installation already holds.
   */
  "join",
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
  /**
   * `publish`: the project new chats with this agent land in, on this side.
   * Null puts them back in the default project; absent leaves it as it is.
   * Refused unless the calling agent belongs to that project.
   */
  projectId?: string | null;
  /** `unpublish`, `inspect`: a publication. */
  publicationId?: string;
  /** `request`: the URL the other person sent. */
  url?: string;
  /**
   * `request`: our own name for the peer. `rename`: the new one, where empty or
   * null clears it.
   */
  label?: string | null;
  /** `rename`: which connection, by the peer id `list` shows. */
  peerId?: string;
  /** `revoke`: which grant. */
  grantId?: string;
  /** `forget`: which roster row. */
  localAgentId?: string;
  /** `inspect`, `code`, `claim`: a pending request this instance knows by its own id. */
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
  /** `invite`: days the link works, a week when left out. */
  expiresInDays?: number;
  /** `invite`: how many joins it admits, unlimited when left out. */
  maxUses?: number;
  /** `join`: the invite link the other installation gave. */
  link?: string;
};

/**
 * Where on the Connections page a person goes: each tab's PATH and its LABEL.
 *
 * The owner of these is the page itself
 * (`ui/src/components/connections/tabs.ts`: the base path, the default tab,
 * `CONNECTIONS_TAB_SLUGS` and `CONNECTIONS_TAB_LABELS`), and the runtime cannot
 * import across that wire. So this is the pinned copy the canon rule allows,
 * and the pin is on the owner's side:
 * `ui/src/test/a2a-connections-assist-and-skill.test.ts` reads this file and
 * fails when a tab is renamed or re-addressed under it.
 *
 * PATHS, NEVER URLS. Half of the sentences that use these are read by the
 * person on the OTHER instance, who opens the path on their own Easy; this
 * instance's origin in front of it would send them to a machine they cannot
 * sign in to.
 */
export const A2A_CONNECTIONS_PATHS = {
  /** Shared by you: publish, the link, who has access. */
  sharedByYou: "/admin/agent-sharing",
  /** Requests: where the OWNER of an agent enters the code. */
  requests: "/admin/agent-sharing/requests",
  /** Shared with you: requests this instance made, and the agents that arrived. */
  sharedWithYou: "/admin/agent-sharing/shared-with-you",
  /** Public links: a sandboxed agent anyone may talk to. */
  publicLinks: "/admin/agent-sharing/public-links",
  /** People & agents: everybody who reached an agent here, as contacts. */
  people: "/admin/agent-sharing/people",
} as const;

export type A2aConnectionsTab = keyof typeof A2A_CONNECTIONS_PATHS;

export const A2A_CONNECTIONS_TAB_LABELS: Record<A2aConnectionsTab, string> = {
  sharedByYou: "Shared by you",
  requests: "Requests",
  sharedWithYou: "Shared with you",
  publicLinks: "Public links",
  people: "People & agents",
};

/**
 * The page's name, the way a person and a model read it: "Agent Sharing"
 * (operator, 2026-09-23; it was "Connections", at `/admin/connections`).
 * Pinned to the page's `CONNECTIONS_PAGE_LABEL` by the same test as the tabs.
 */
export const A2A_CONNECTIONS_PAGE_LABEL = "Agent Sharing";

/** "Agent Sharing > Requests", the way a person finds the tab by eye. */
export function a2aConnectionsTabName(tab: A2aConnectionsTab): string {
  return `${A2A_CONNECTIONS_PAGE_LABEL} > ${A2A_CONNECTIONS_TAB_LABELS[tab]}`;
}

/**
 * The same, with the path, for a reader that builds a link: a model.
 *
 * A person is shown the label and the chat's own link; an agent needs the
 * address to make that link from, and one it was handed cannot be one it made
 * up.
 */
export function a2aConnectionsTabPhrase(tab: A2aConnectionsTab): string {
  return `${a2aConnectionsTabName(tab)} (${A2A_CONNECTIONS_PATHS[tab]})`;
}

// ---------------------------------------------------------------------------
// What the chat draws in a copy box
// ---------------------------------------------------------------------------

/**
 * A value the person has to get OUT of the chat and into a message to somebody:
 * a share link, a pairing code, a public address.
 *
 * Operator, 2026-09-21: "when a sharing link is made that should be put in a
 * copy box (the code exchange)". A value inside a sentence gets copied with the
 * full stop after it. So the tool's answer carries one typed line per value,
 * and the chat draws that line as a monospace box with a copy button beside the
 * step that produced it, rather than hoping the model formats it.
 *
 * TYPED, NOT PARSED OUT OF PROSE. The line is the marker and a JSON object of
 * this shape; the ui reads it with `ui/src/lib/a2a-copy-box.ts`, whose copy of
 * the marker and the kinds is pinned by `contract.ui-parity.test.ts`.
 *
 * It rides the tool RESULT, so it appears in the chat the agent is working in.
 * A system entry would have gone to the default agent's main chat, which is not
 * always where the person is.
 */
export const A2A_TOOL_COPY_MARKER = "[[oc:a2a-copy]]";

export const A2A_TOOL_COPY_KINDS = ["share_link", "pairing_code", "open_address", "chat_invite"] as const;

export type A2aToolCopyKind = (typeof A2A_TOOL_COPY_KINDS)[number];

export type A2aToolCopyBox = {
  kind: A2aToolCopyKind;
  /** Exactly what goes on the clipboard. */
  value: string;
  /** `pairing_code`: when it stops working. */
  expiresAtMs?: number;
};

/** The one line the chat reads. Its own text block in the tool's answer. */
export function a2aToolCopyBoxLine(box: A2aToolCopyBox): string {
  return `${A2A_TOOL_COPY_MARKER} ${JSON.stringify(box)}`;
}

/**
 * The refusal an agent gets if it asks for the one thing only a person may do.
 *
 * A tool refusal is a routing decision because a model reads it
 * (`dev-skills/router-coding`), so it says what to do next rather than only
 * that the answer is no. The page it names comes from `A2A_CONNECTIONS_PATHS`,
 * so the sentence cannot point at a tab that does not exist.
 */
export const A2A_TOOL_HUMAN_ONLY_REFUSAL =
  "a2a_human_confirmation_required: entering a pairing code is the one step a person takes, and no tool does it. " +
  `The person who owns the agent enters it on their own Easy, under ${a2aConnectionsTabPhrase("requests")}.`;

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
 * it, and an instance on either side of the change is refused by name rather
 * than failing in the middle.
 *
 * VERSION 4 is the copied secret and the proof of knowledge
 * (`pairing/proof.ts`, `planning/a2a-agent-sharing/docs/pairing-security.md`).
 * The short authenticated string is GONE, not kept beneath: there is no
 * commitment, no ephemeral key and no reveal. The asking installation mints a
 * 150-bit secret it never sends, proves knowledge of it on `pair/prove`, and
 * the owner answers an approved status with a proof of its own, which the
 * asking side verifies before it imports anything. A CLEAN CUT: a version 3
 * body or reply is refused by name, in both directions, because a version 3
 * `approved` carries no proof and reading it as a version 4 one would be the
 * whole defect back. Pending requests do not survive the upgrade (the schema
 * migration deletes them; they live ten minutes and a person asks again), and
 * EXISTING CONNECTIONS ARE UNTOUCHED: nothing of a pairing's wire is kept on a
 * peer, a publication, a grant or an import, so a connection made under
 * version 3 and one made under version 4 are the same rows.
 */
export const A2A_PAIRING_WIRE_VERSION = 4;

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
  /**
   * The peer said `approved` and did not prove it holds the secret this
   * instance minted (pairing wire 4, `pairing/outgoing.ts`).
   *
   * Its own token for the reason `peer_key_changed` has one: it means the link
   * did not lead to the installation the code was given to, and the page has to
   * say that rather than "they turned it down". Nothing was imported.
   */
  "peer_unproven",
  /** The same, for the last time: the request is gone and a person starts again. */
  "peer_unproven_ended",
  "bad_url",
  "self_peer",
  "unknown_agent",
  "imported_agent",
  /** The project named on a publish or a claim is not one this caller may use. */
  "unknown_project",
  /** The name or description on a publish is not text this instance will show. */
  "invalid_profile",
  "no_origin",
  "unknown_publication",
  "not_local",
  "not_imported",
  "unknown_grant",
  /** No such connection to rename, or it is this instance's own row. */
  "unknown_peer",
  /** A connection's name that is too long, or not text a person would type on one line. */
  "invalid_label",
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
  /** An invite was asked for in a chat no other installation or visitor started with an agent published here. */
  "not_hosted_chat",
  /** An invite's expiry or use limit is not a whole number in range. */
  "invalid_invite",
  /** No such invite here. */
  "unknown_invite",
  // Joining a chat another installation hosts (`invites/join-refusals.ts` owns
  // what each one means; pinned against it by `invites/join.test.ts`).
  "bad_join_link",
  "join_no_grant",
  "join_unconfirmed",
  "join_invalid",
  "join_revoked",
  "join_expired",
  "join_used_up",
  "join_chat_gone",
] as const;

export type A2aOperatorRefusalReason = (typeof A2A_OPERATOR_REFUSAL_REASONS)[number];

// ---------------------------------------------------------------------------
// Card data
// ---------------------------------------------------------------------------

/**
 * What the three `a2a-pair-*` system entries carry in `data`.
 *
 * Safe facts and ids only. The code is never here: a notice is a persisted
 * entry that outlives a ten-minute code, and it is written on BOTH sides, where
 * only the requester's has a code to show. The person sees the code in the copy
 * box the tool's answer carries (`A2A_TOOL_COPY_MARKER`) or on the page. The UI
 * resolves everything else from the id.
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
