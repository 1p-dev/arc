/**
 * The agent-sharing wire vocabulary, UI side.
 *
 * A copy, and a deliberate one, in the manner of `agentExecutionKind.ts`: the
 * owners are `runtime/src/a2a/contract.ts` (the method names and the card
 * shapes), `runtime/src/gateway/protocol/schema/a2a.ts` (the row shapes) and
 * `runtime/src/canon/a2a-grant-state.ts` (states and directions). The UI cannot
 * import across the wire, so the choice is copy-and-pin or restate-the-logic,
 * and a copy pinned by a parity test is the lesser evil. That pin lives beside
 * the runtime owner, the way `agent-execution-kind.ui-parity.test.ts` does.
 *
 * Two rules travel with this file and are the reason it exists as one module
 * rather than as types scattered through the page. A pairing code appears in
 * exactly one result (`a2a.pair.code`) and one params (`a2a.pair.approve`), and
 * both calls are refused to anything that is not an authenticated person, so
 * the page makes them itself and never through an agent. And a list row never
 * carries a code: if you find yourself reading one off a row shape here, the
 * row is wrong, not the rule.
 */

/** The method names, exactly as the gateway advertises them. */
export const A2A_RPC = {
  publish: "a2a.publish",
  sharePreview: "a2a.share.preview",
  unpublish: "a2a.unpublish",
  publicationList: "a2a.publication.list",
  pairRequest: "a2a.pair.request",
  pairCode: "a2a.pair.code",
  pairPoll: "a2a.pair.poll",
  pairClaim: "a2a.pair.claim",
  pairList: "a2a.pair.list",
  pairGet: "a2a.pair.get",
  pairApprove: "a2a.pair.approve",
  pairReject: "a2a.pair.reject",
  peerList: "a2a.peer.list",
  peerRename: "a2a.peer.rename",
  grantRevoke: "a2a.grant.revoke",
  importedList: "a2a.imported.list",
  importedRemove: "a2a.imported.remove",
  importedRefresh: "a2a.imported.refresh",
} as const;

/**
 * What a model may never call. Here so the page can assert it owns them, and so
 * a reader of this file learns the rule from the data rather than a comment
 * somewhere else.
 *
 * ENTERING a pairing code (`pairApprove`) is the whole of the pairing half, on
 * the operator's ruling of 2026-09-21: an agent runs the rest, showing the code
 * of a request its own installation made and finishing the import included.
 * The runtime's `a2a/contract.ts` records what that gave up. The page keeps
 * calling `pairCode` and `pairClaim` for the person who prefers to do it here.
 */
/**
 * No public-link method is here: a public link is a share of kind `agent`
 * since the sharing round (planning/shared-documents D29), managed through
 * `shares.*` (`gateway/sharesApi.ts`), whose own list of person-only methods
 * is `SHARES_HUMAN_ONLY_RPC_METHODS`.
 */
export const A2A_HUMAN_ONLY_RPC: readonly string[] = [A2A_RPC.pairApprove];

export const A2A_GRANT_STATES = ["pending", "active", "revoked"] as const;
export type A2aGrantState = (typeof A2A_GRANT_STATES)[number];

export const A2A_GRANT_DIRECTIONS = ["import", "export"] as const;
export type A2aGrantDirection = (typeof A2A_GRANT_DIRECTIONS)[number];

export type A2aPeerRow = {
  peerId: string;
  /** The identity. Shown because two peers may carry the same label. */
  keyId: string;
  label?: string;
  isSelf: boolean;
  createdAtMs: number;
};

/**
 * The card a shared agent shows, wherever it is shown.
 *
 * Authored FOR THE SHARE by the operator or agent publishing it, never derived
 * from the agent's own configuration (operator ruling, 2026-09-20). The runtime
 * fetches a peer's, sanitises it and hands this shape over; the UI renders it
 * and parses nothing.
 */
export type A2aShareCard = {
  /** Always present: a neutral name when the other operator wrote none. */
  displayName: string;
  description?: string;
  /**
   * A path on THIS instance, beginning with a slash, for a picture this
   * instance imported and keeps. Never an absolute URL: the browser must not be
   * handed an address on somebody else's host.
   */
  avatarPath?: string;
  /** False when the other instance could not be reached or could not be read. */
  fetched: boolean;
};

/** What a card says when nobody wrote a name. The runtime's word, copied. */
export const A2A_NEUTRAL_SHARE_NAME = "A shared agent";

export type A2aPublicationRow = {
  publicationId: string;
  hostPeerId: string;
  hostAgentId: string;
  /** True when this instance hosts it, i.e. it is one of ours. */
  isLocal: boolean;
  /**
   * Ours only: false once the operator stopped sharing it. No link answers and
   * nobody can ask for it; the row stays for the approvals and chats that point
   * at it. Read it through `isSharedPublication`.
   */
  shared?: boolean;
  /** The name on the share card, authored for the people it is shared with. */
  displayName?: string;
  /** The light description on the same card. */
  description?: string;
  /**
   * THE LINK to send somebody, carrying an unguessable token.
   *
   * Only on one of OURS, and only once this installation has a public URL. A
   * peer's link is theirs to give out and is not shown back to us.
   */
  shareUrl?: string;
  /** A local path for a peer's imported picture. Never an absolute URL. */
  avatarPath?: string;
  /**
   * Which project this publication's new chats land in, chosen by the
   * PUBLISHER. Absent means the instance's default project, and so does a
   * project that has since been deleted.
   */
  projectId?: string;
  /**
   * The A2A protocol endpoint, where messages go once there is a grant. NOT
   * the link a person is sent, which is `shareUrl` above.
   */
  cardUrl?: string;
  createdAtMs: number;
};

/**
 * One of ours that is shared right now.
 *
 * An agent whose sharing was stopped has no link and appears nowhere a shared
 * agent does: not under Agents you share, where it goes back to the picker to be
 * shared again, and not on Public links, which offers only what is shared.
 */
export function isSharedPublication(row: A2aPublicationRow): boolean {
  return row.isLocal && row.shared !== false;
}

export type A2aGrantRow = {
  grantId: string;
  direction: A2aGrantDirection;
  /**
   * The peer this grant names, or the reserved literal `@open`.
   *
   * An open publication's grant has no peer behind it, so `granteePeerId`
   * resolves to no row in the peer list. Branch on `granteeKind`, never on the
   * literal: a page that puts `@open` in a peer column is showing a caller that
   * does not exist.
   */
  granteePeerId: string;
  granteeKind: "peer" | "open";
  publicationId: string;
  state: A2aGrantState;
  approvedAtMs?: number;
  revokedAtMs?: number;
  createdAtMs: number;
  /**
   * Where the other installation is called back, on a grant approved for it:
   * the address in its signed request. Absent when it gave none.
   */
  returnOrigin?: string;
};

/** A pending request WITHOUT its secret. There is no code field, by design. */
export type A2aPairingRequestRow = {
  requestId: string;
  direction: A2aGrantDirection;
  granteePeerId: string;
  /** The publication asked for, on a request made OF us. Empty on one WE made. */
  publicationId: string;
  /**
   * A request WE made: where the pasted link led, as an origin, and the id of
   * the key that answered there.
   *
   * What was ASKED, unproved, and never an installation this one knows: the
   * runtime writes no peer and no publication for it until the other side has
   * proved it holds the code, so a link that leads somewhere else can name
   * nothing here but its own request.
   */
  askedOrigin?: string;
  askedKeyId?: string;
  attempts: number;
  /** What `attempts` counts towards. The runtime owns the limit; this carries it. */
  maxAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
  /** True when this side holds the code, i.e. we started the request. */
  holdsCode: boolean;
  /**
   * Where the asking installation may be called back, on an INCOMING request.
   *
   * Shown to the approving person before they press Approve, because approving
   * also lets this installation send later messages in those conversations back
   * to it. Absent means they gave none, which is legitimate and costs only the
   * later follow-up: answers inside a conversation still reach them.
   */
  returnOrigin?: string;
};

/** Why a registered import cannot be sent work. Owned by the contract. */
export type A2aImportUnavailableReason =
  | "grant_revoked"
  | "grant_pending"
  | "no_transport"
  | "not_imported"
  | "unmapped"
  | "unknown_grant"
  | "unknown_publication"
  | "unknown_peer";

export type A2aImportedAgentRow = {
  localAgentId: string;
  grantId: string;
  /** Empty when the chain behind the registration is broken; `reason` says so. */
  peerId: string;
  publicationId: string;
  /** Registered and dispatchable are separate claims. */
  dispatchable: boolean;
  reason?: A2aImportUnavailableReason;
  createdAtMs: number;
};

// ---------------------------------------------------------------------------
// Result shapes the page reads
// ---------------------------------------------------------------------------

export type A2aPublishResult = { publication: A2aPublicationRow; shareUrl: string };
/** The card behind a pasted link, fetched by the runtime. Grants nothing. */
export type A2aSharePreviewResult = { card: A2aShareCard; url: string };
export type A2aUnpublishResult = { publicationId: string; revokedGrants: number };
export type A2aPublicationListResult = { publications: A2aPublicationRow[] };
export type A2aPairRequestResult = {
  /** The request and no peer or publication: neither exists until the other side proves itself. */
  request: A2aPairingRequestRow;
  /** Where the pasted link led, as an origin, echoed back. Always present. */
  cardUrl: string;
};
/** The only result in the family that carries a secret. */
export type A2aPairCodeResult = { requestId: string; code: string; expiresAtMs: number };
/** What the other installation says. Never an import: see `A2aPairClaimResult`. */
export type A2aPairPollResult = { state: "approved" | "pending" };
export type A2aPairClaimResult = {
  state: "approved" | "pending";
  imported?: A2aImportedAgentRow;
};
export type A2aPairListResult = {
  requests: A2aPairingRequestRow[];
  peers: A2aPeerRow[];
  publications: A2aPublicationRow[];
};
export type A2aPairApproveResult = {
  grant: A2aGrantRow;
  peer: A2aPeerRow;
  publication: A2aPublicationRow;
};
export type A2aPeerListResult = { peers: A2aPeerRow[]; grants: A2aGrantRow[] };
export type A2aPeerRenameResult = { peer: A2aPeerRow };

/**
 * A public link: a sandboxed agent anybody may talk to, a share of kind
 * `agent` (planning/shared-documents D29), drawn from the `agent` slot of its
 * share view (`runtime/src/a2a/open/share-view.ts`).
 *
 * THERE IS NO TOKEN FIELD AND THERE NEVER WILL BE. `hasLink` says whether an
 * address exists; the address arrives in the answer of `shares.create` and
 * `shares.rotate`, and the owner's own page can ask for it again with
 * `shares.get`. If you find yourself reading a token off a row shape here, the
 * row is wrong.
 */
export type A2aOpenCaps = {
  /**
   * Three of these are NULLABLE and null means UNLIMITED.
   *
   * The daily allowance, the per-conversation turn cap and the retention window
   * are the operator's choice rather than the platform's default (operator
   * ruling, 2026-09-20), and a link is opened with none of them set. A page that
   * renders `null` as `0`, or as "no data", tells an operator the opposite of
   * what is true. The other nine are flood, concurrency and runaway guards and
   * are always a number.
   */
  turnsPerConversation: number | null;
  turnsPerMinutePerConversation: number;
  newConversationsPerHourPerAddress: number;
  concurrentConversations: number;
  newConversationsPerMinute: number;
  turnsPerMinute: number;
  concurrentStreams: number;
  concurrentStreamsPerAddress: number;
  roundTripCeiling: number;
  streamDeadlineMs: number;
  dailyAllowance: number | null;
  retentionDays: number | null;
};

export type A2aOpenCounters = {
  conversations: number;
  turnsUsed: number;
  refusals: number;
  lastRefusalReason?: string;
  lastRefusalAtMs?: number;
};

/**
 * What a link the page is shown can be doing.
 *
 * Never `pending`: the runtime keeps that state for a link being opened, and a
 * row left in it is no link at all, so the reader below leaves it out and the
 * page shows its agent as not open, with Open to anyone, which finishes it.
 */
export const A2A_OPEN_STATES = ["open", "suspended"] as const;
export type A2aOpenState = (typeof A2A_OPEN_STATES)[number];

export type A2aOpenPublicationRow = {
  /** The share this link is: what `shares.update`, `shares.rotate`, `shares.end` and `shares.get` take. */
  shareId: string;
  publicationId: string;
  hostAgentId: string;
  state: A2aOpenState;
  hasLink: boolean;
  caps: A2aOpenCaps;
  counters: A2aOpenCounters;
  originAllowlist: string[];
  /** True when the stored list will not read. Not the same as empty. */
  originAllowlistUnreadable: boolean;
  visitorNotice?: string;
  restoreWithheldTools: boolean;
  suspensionReason?: "operator" | "not_sandboxed";
  suspendedAtMs?: number;
  allowanceWindowStartedAtMs?: number;
  openedAtMs?: number;
  /** Whether the agent behind it answers `sandboxed` right now. */
  eligible: boolean;
  createdAtMs: number;
  updatedAtMs: number;
};

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A share view's `agent` slot as a row, or null when it is not one the page can
 * draw: no publication, a state it does not know, or `pending` (a link that
 * never finished opening, shown as not open). Read once, at the boundary.
 */
export function readAgentShareSlot(raw: unknown, shareId: string): A2aOpenPublicationRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const state = A2A_OPEN_STATES.find((value) => value === row.state);
  const caps = row.caps && typeof row.caps === "object" ? (row.caps as A2aOpenCaps) : null;
  const counters = row.counters && typeof row.counters === "object" ? (row.counters as A2aOpenCounters) : null;
  if (typeof row.publicationId !== "string" || typeof row.hostAgentId !== "string" || !state || !caps || !counters) {
    return null;
  }
  return {
    shareId,
    publicationId: row.publicationId,
    hostAgentId: row.hostAgentId,
    state,
    hasLink: row.hasLink === true,
    caps,
    counters,
    originAllowlist: Array.isArray(row.originAllowlist)
      ? row.originAllowlist.filter((entry): entry is string => typeof entry === "string")
      : [],
    originAllowlistUnreadable: row.originAllowlistUnreadable === true,
    ...(typeof row.visitorNotice === "string" ? { visitorNotice: row.visitorNotice } : {}),
    restoreWithheldTools: row.restoreWithheldTools === true,
    ...(row.suspensionReason === "operator" || row.suspensionReason === "not_sandboxed"
      ? { suspensionReason: row.suspensionReason }
      : {}),
    ...(finite(row.suspendedAtMs) === undefined ? {} : { suspendedAtMs: finite(row.suspendedAtMs) }),
    ...(finite(row.allowanceWindowStartedAtMs) === undefined
      ? {}
      : { allowanceWindowStartedAtMs: finite(row.allowanceWindowStartedAtMs) }),
    ...(finite(row.openedAtMs) === undefined ? {} : { openedAtMs: finite(row.openedAtMs) }),
    eligible: row.eligible === true,
    createdAtMs: finite(row.createdAtMs) ?? 0,
    updatedAtMs: finite(row.updatedAtMs) ?? 0,
  };
}

/**
 * One chat invite: the `chat` slot of a share view of kind `chat`. No token and
 * no digest; the owner's person reads the link again with `shares.get`.
 */
export type A2aChatInviteRow = {
  inviteId: string;
  sessionKey: string;
  publicationId: string;
  hostAgentId?: string;
  state: "live" | "revoked" | "expired" | "used_up";
  uses: number;
  maxUses?: number;
  expiresAtMs: number;
  revokedAtMs?: number;
  createdAtMs: number;
};

const A2A_CHAT_INVITE_STATES = ["live", "revoked", "expired", "used_up"] as const;

/** The `chat` slot of a share view, or null when the runtime sent none or something else. */
export function readChatShareSlot(raw: unknown): A2aChatInviteRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const state = A2A_CHAT_INVITE_STATES.find((value) => value === row.state);
  const uses = finite(row.uses);
  const expiresAtMs = finite(row.expiresAtMs);
  if (
    typeof row.inviteId !== "string" ||
    typeof row.sessionKey !== "string" ||
    typeof row.publicationId !== "string" ||
    !state ||
    uses === undefined ||
    expiresAtMs === undefined
  ) {
    return null;
  }
  const maxUses = finite(row.maxUses);
  const revokedAtMs = finite(row.revokedAtMs);
  return {
    inviteId: row.inviteId,
    sessionKey: row.sessionKey,
    publicationId: row.publicationId,
    ...(typeof row.hostAgentId === "string" ? { hostAgentId: row.hostAgentId } : {}),
    state,
    uses,
    ...(maxUses === undefined ? {} : { maxUses }),
    expiresAtMs,
    ...(revokedAtMs === undefined ? {} : { revokedAtMs }),
    createdAtMs: finite(row.createdAtMs) ?? 0,
  };
}
export type A2aGrantRevokeResult = { grant: A2aGrantRow };
export type A2aImportedListResult = {
  imported: A2aImportedAgentRow[];
  peers: A2aPeerRow[];
  publications: A2aPublicationRow[];
};
export type A2aImportedRemoveResult = { localAgentId: string; revokedGrant: boolean };
/**
 * The card after a refresh, with `fetched` saying whether this one reached the
 * other installation.
 *
 * `fetched: false` is not an error and must not be drawn as one: the card it
 * carries is what the row already held, so a surface that blanked it would take
 * away a name the operator approved because a peer was switched off.
 */
export type A2aImportedRefreshResult = { localAgentId: string; card: A2aShareCard };

// ---------------------------------------------------------------------------
// Words for the page
// ---------------------------------------------------------------------------

/**
 * What to call another installation: the best name this one truthfully has.
 *
 * A name somebody gave it, then the host it answers at, and otherwise the
 * plain words for one. Nothing on the pairing wire carries an installation's
 * own name, so there is none to prefer, and the name on a share card is the
 * AGENT's and says nothing about who runs it.
 *
 * NEVER AN ID. This used to end on the start of the key ("Installation
 * c083aaac") and printed the key beside every name, and a public link's grant,
 * whose grantee is the reserved `@open`, came out as "Installation @open"
 * (operator report, 2026-09-23). A key, a peer id or a grant id is support
 * detail and not a name; an installation nobody has named and whose address
 * is unknown is "Another installation", and the Rename control is how a person
 * tells two of those apart.
 */
export function peerName(peer: A2aPeerRow | undefined, host?: string): string {
  const label = peer?.label?.trim();
  if (label) return label;
  if (host) return host;
  return A2A_UNNAMED_INSTALLATION;
}

/** What an installation with no name and no known address is called. */
export const A2A_UNNAMED_INSTALLATION = "Another installation";

/**
 * What the installation an imported agent runs on is called, from the imported
 * list alone: the name the Connections page gives the same row.
 *
 * For a surface that names one agent's host and has no reason to read the five
 * lists the Connections page reads. The imported list carries the peers and the
 * publications behind its rows, and a publication's address is where the host
 * answers, so the label and the host are both here. An agent the list does not
 * know gets the plain words for an installation, never an id.
 */
export function importedAgentInstallationName(
  listed: Partial<A2aImportedListResult>,
  localAgentId: string,
): string {
  const row = (listed.imported ?? []).find((imported) => imported.localAgentId === localAgentId);
  if (!row) return A2A_UNNAMED_INSTALLATION;
  const peer = (listed.peers ?? []).find((candidate) => candidate.peerId === row.peerId);
  return peerName(peer, peerHosts(listed.publications ?? [], []).get(row.peerId));
}

/** Who holds a public link's grant: anybody with the address, and nobody in particular. */
export const A2A_PUBLIC_LINK_HOLDER = "Public link";

/**
 * Who holds an approval, as a row names them.
 *
 * A public link's grant has no installation behind it (its grantee is the
 * reserved `@open`), so it is "Public link", decided on `granteeKind` and never
 * on the literal. Everything else is the installation on the other side.
 */
export function grantHolderName(
  row: Pick<A2aGrantRow, "granteeKind">,
  peer: A2aPeerRow | undefined,
  host?: string,
): string {
  return row.granteeKind === "open" ? A2A_PUBLIC_LINK_HOLDER : peerName(peer, host);
}

/** The host an address answers at, and nothing after it. Undefined when it will not parse. */
function hostOf(address: string | undefined): string | undefined {
  if (!address) return undefined;
  try {
    return new URL(address).host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where each known installation answers, from what the lists already carry.
 *
 * Three facts and no new one. An installation that HOSTS an agent shared with
 * us is known by that agent's protocol address, of which only the host is read:
 * the path names the owner's private id for their agent. One that is ASKING for
 * ours is known by the reply address in its signed request, and one we have
 * APPROVED by the same address, kept on its grant.
 *
 * THE HOST IS WHAT NAMES AN INSTANCE THAT ASKED US, because it sends no name
 * for itself. The label it once sent was its person's word for US, and stored
 * as its own name it left two instances paired both ways calling each other the
 * same thing.
 */
export function peerHosts(
  publications: readonly A2aPublicationRow[],
  requests: readonly A2aPairingRequestRow[],
  grants: readonly A2aGrantRow[] = [],
): Map<string, string> {
  const hosts = new Map<string, string>();
  for (const publication of publications) {
    const host = publication.isLocal ? undefined : hostOf(publication.cardUrl);
    if (host) hosts.set(publication.hostPeerId, host);
  }
  for (const request of requests) {
    const host = request.direction === "export" ? hostOf(request.returnOrigin) : undefined;
    if (host && !hosts.has(request.granteePeerId)) hosts.set(request.granteePeerId, host);
  }
  for (const grant of grants) {
    const host = grant.direction === "export" && grant.granteeKind === "peer" ? hostOf(grant.returnOrigin) : undefined;
    if (host && !hosts.has(grant.granteePeerId)) hosts.set(grant.granteePeerId, host);
  }
  return hosts;
}

/**
 * The installation a request or an approval is ABOUT, which is not always its
 * grantee.
 *
 * The grantee of an `export` is the other installation. The grantee of an
 * `import` is THIS one, because the approval is ours to use, so a row that named
 * its grantee was naming ourselves: "Instance 1a2b3c4d" under "Access you have
 * been given" was this installation's own key. The other side of an import is
 * whoever hosts the agent.
 */
export function counterpartPeerId(
  row: { direction: A2aGrantDirection; granteePeerId: string },
  publication: A2aPublicationRow | undefined,
): string {
  return row.direction === "export" ? row.granteePeerId : (publication?.hostPeerId ?? "");
}

/** As much of a roster row as a name needs. A whole row is fine. */
export type A2aNamedAgent = { id: string; name?: string; identity?: { name?: string } | null };

/** The roster's name for an agent, the one every other surface shows, or undefined. */
export function rosterName(agent: A2aNamedAgent | undefined): string | undefined {
  return agent?.identity?.name?.trim() || agent?.name?.trim() || undefined;
}

/**
 * What THIS installation calls the agent behind a publication.
 *
 * One of OURS is called what the roster calls it, then the name on its share
 * card, and its id only when there is nothing else. The card's name is what the
 * other side sees, and a card left unnamed shows them the neutral name; neither
 * is how the operator knows their own agent, and the row on "Who has access"
 * that said "eira" was the id of an agent the roster calls something else.
 *
 * A PEER'S is called by its card, and never by its `hostAgentId`: that is the
 * other operator's private word for their agent. An import has a better name
 * still, its own roster row (`importedAgentName`); this is for the rows that
 * have no import behind them.
 */
export function publicationName(
  publication: A2aPublicationRow | undefined,
  roster: readonly A2aNamedAgent[],
): string {
  if (!publication) return A2A_NEUTRAL_SHARE_NAME;
  if (publication.isLocal) {
    const agent = roster.find((row) => row.id === publication.hostAgentId);
    return rosterName(agent) || publication.displayName?.trim() || publication.hostAgentId;
  }
  return publication.displayName?.trim() || A2A_NEUTRAL_SHARE_NAME;
}

/**
 * What this installation calls an agent that was shared with it: its own roster
 * row's name, which the operator may have changed, then the card it arrived
 * with.
 */
export function importedAgentName(
  row: Pick<A2aImportedAgentRow, "localAgentId">,
  publication: A2aPublicationRow | undefined,
  roster: readonly A2aNamedAgent[],
): string {
  const agent = roster.find((entry) => entry.id === row.localAgentId);
  return rosterName(agent) || publicationCard(publication).displayName;
}

/**
 * The sentence under one of our own agents when the other side sees it by
 * another name, or null when the two agree.
 *
 * The row names the agent the way the operator knows it; the card's name is
 * what a person holding the link is shown, and that is worth saying when it
 * differs, most of all when it is the neutral name because nobody wrote one.
 */
export function sharedAsWords(publication: A2aPublicationRow | undefined, ownName: string): string | null {
  if (!publication?.isLocal) return null;
  const shown = publicationCard(publication).displayName;
  return shown === ownName ? null : `They see it as “${shown}”.`;
}

/**
 * A publication row as a card.
 *
 * The one place a row becomes a card, so the four surfaces that show one -- the
 * publish list, the approval row, the imported list and the chat cards -- keep
 * agreeing about what a row with no profile looks like.
 *
 * `fetched` is true because a row IS what this installation knows: for one of
 * ours it is what we wrote, and for a peer's it is what the last fetch brought
 * back. The false case belongs to a live preview that could not reach anybody.
 */
export function publicationCard(publication: A2aPublicationRow | undefined): A2aShareCard {
  return {
    displayName: publication?.displayName?.trim() || A2A_NEUTRAL_SHARE_NAME,
    ...(publication?.description ? { description: publication.description } : {}),
    ...(publication?.avatarPath ? { avatarPath: publication.avatarPath } : {}),
    fetched: true,
  };
}

/**
 * The agent on THIS instance behind a publication of OURS, for its face.
 *
 * Only for one of ours. A peer's `hostAgentId` is their private word for their
 * agent: it names nothing here, and an id that happened to match a local
 * agent's would put that agent's face on a stranger's card.
 *
 * The roster row when the roster has it, and the bare id when it has not
 * answered yet or the agent has since gone: `{ id }` is what every other
 * surface hands `lib/agentAvatar.ts` in that case, so the generated face is the
 * same one.
 */
export function ownPublicationAgent<T extends { id: string }>(
  publication: A2aPublicationRow | undefined,
  roster: readonly T[],
): T | { id: string } | undefined {
  if (!publication?.isLocal) return undefined;
  return roster.find((agent) => agent.id === publication.hostAgentId) ?? { id: publication.hostAgentId };
}

/** The same, for an import: the roster row this instance minted for it. */
export function importedLocalAgent<T extends { id: string }>(
  row: Pick<A2aImportedAgentRow, "localAgentId">,
  roster: readonly T[],
): T | { id: string } {
  return roster.find((agent) => agent.id === row.localAgentId) ?? { id: row.localAgentId };
}

/**
 * How long the two profile fields may be, mirrored from the runtime.
 *
 * Copied deliberately, like the rest of this file: the UI cannot import across
 * the wire, and a box that let somebody type past the limit would refuse at the
 * server with the caret already past the end of what it would keep.
 * `contract.ui-parity.test.ts` pins both numbers against their owner.
 */
export const A2A_SHARE_NAME_MAX_CHARS = 128;
export const A2A_SHARE_DESCRIPTION_MAX_CHARS = 280;

/** How long this installation's own name for a connection may be. Pinned the same way. */
export const A2A_PEER_LABEL_MAX_CHARS = 64;

/** Plain words for the authorization direction, from this instance's side. */
export function directionWords(direction: A2aGrantDirection): { noun: string; sentence: string } {
  return direction === "export"
    ? { noun: "They use ours", sentence: "Someone else's instance uses an agent of ours." }
    : { noun: "We use theirs", sentence: "We use an agent on someone else's instance." };
}

export function grantStateWords(state: A2aGrantState): string {
  if (state === "active") return "Approved";
  if (state === "pending") return "Waiting for approval";
  return "Ended";
}

/**
 * Why a shared agent cannot be used right now, in the operator's terms.
 *
 * Three different answers with three different remedies, and collapsing them
 * into one grey "unavailable" destroys the only thing the operator needed
 * (`dev-skills/ui-design`, report at the true level). Every sentence is the
 * runtime's word rendered, never a guess this file makes on its behalf.
 *
 * `no_transport` stopped meaning "the feature does not exist yet" when section
 * 02 chunk B landed. It now means this installation cannot carry the work --
 * an older build, or a process that did not install its routes -- which is a
 * different remedy and says so.
 *
 * The last group is a broken chain behind the registration -- the row exists
 * and what it pointed at does not. Nothing an operator can fix from the outside,
 * so it says what is true and points at the one control that helps.
 */
const IMPORT_UNAVAILABLE_SENTENCES: Record<A2aImportUnavailableReason, string> = {
  grant_revoked: "Access to this agent has ended. Ask the other side to share it again.",
  grant_pending: "Waiting for the other side to approve. Nothing can be sent yet.",
  no_transport: "This installation cannot reach shared agents right now. If it keeps saying this, it needs updating.",
  not_imported: "This agent did not come from another installation.",
  unmapped: "Player One has lost the link between this agent and the installation it came from. Remove it and pair again.",
  unknown_grant: "The approval behind this agent is gone. Remove it and pair again.",
  unknown_publication: "The agent it points at is no longer shared. Remove it and pair again.",
  unknown_peer: "The installation this agent came from is no longer known here. Remove it and pair again.",
};

export function importedUnavailableReason(row: A2aImportedAgentRow): string | null {
  if (row.dispatchable) return null;
  const sentence = row.reason ? IMPORT_UNAVAILABLE_SENTENCES[row.reason] : undefined;
  // A reason this build has not heard of still gets an answer, because a row
  // that goes quiet reads as a bug in the roster.
  return sentence ?? "This agent cannot be used right now.";
}

/**
 * How many goes are left at the code, in words.
 *
 * The count spent is not the useful half: a person being read a code down the
 * phone wants to know whether a mishearing is recoverable. The limit is the
 * runtime's, carried on the row, so this never keeps a copy of it.
 */
export function attemptsLeftWords(row: { attempts: number; maxAttempts: number }): string {
  const left = row.maxAttempts - row.attempts;
  if (left <= 0) return "no tries left";
  if (left === 1) return "last try";
  return `${left} tries left`;
}

/** Controls that belong to the instance that HOSTS an agent, never to us. */
export const REMOTE_AGENT_HOSTED_CONTROLS = [
  "model",
  "effort",
  "tools",
  "workspace",
  "memory",
] as const;

export const REMOTE_AGENT_CONTROL_REASON =
  "This agent runs on the instance that shared it. Its model, effort, tools, files and memory are set there.";

/**
 * What the chat says about a message that will not be answered.
 *
 * The runtime writes one typed entry, `a2a-delivery-failed`, and says which of
 * two things happened in `data.a2aDelivery`: `failed` (the message did not get
 * there, or the other installation ended the exchange without an answer) and
 * `unknown` (nothing could be established). The entry's own text carries the
 * runtime's detail, which can be a socket error or a token, so the chat never
 * shows it: the sentence is chosen from the state, in a person's words.
 *
 * Transcripts written before 2026-09-21 also hold `pending` and `recovered`.
 * Both bracketed a slow answer with a notice about nothing, so they read as
 * nothing here, as does any state this build has not heard of.
 */
export const A2A_DELIVERY_ENTRY_TYPE = "a2a-delivery-failed";

const A2A_DELIVERY_NOTICE_SENTENCES = {
  failed: "That message did not go through to the other installation.",
  unknown: "Player One could not confirm that message reached the other installation.",
} as const;

export type A2aDeliveryNoticeState = keyof typeof A2A_DELIVERY_NOTICE_SENTENCES;

export function a2aDeliveryNotice(
  system: { type: string; data?: Record<string, unknown> } | undefined,
): { state: A2aDeliveryNoticeState; text: string } | null {
  if (system?.type !== A2A_DELIVERY_ENTRY_TYPE) return null;
  const state = system.data?.a2aDelivery;
  if (state !== "failed" && state !== "unknown") return null;
  return { state, text: A2A_DELIVERY_NOTICE_SENTENCES[state] };
}

/** What the thread says while a chat waits for an agent on another installation. */
export function remoteReplyWaitingWords(agentDisplayName: string): string {
  return `Waiting for ${agentDisplayName}`;
}

/**
 * What to call a message from another instance whose authorship will not read.
 *
 * The runtime's conversion is total and degrades to an honest remote agent, so
 * this is the residual case: a stored block that lost a field, or an older row.
 * The answer is still remote and still not local -- what it must never become is
 * the chat's own agent, which would attribute a peer's words to something that
 * runs here, or the viewing operator, which would attribute them to the reader.
 */
export const REMOTE_AUTHOR_FALLBACK_NAME = "Shared agent";

/**
 * Who else reads what is typed into a chat with a shared agent.
 *
 * `planning/a2a-agent-sharing/docs/conversations.md` requires the shared
 * composer to make its external audience clear, and this is that sentence. It
 * says where the words GO, which is a fact about the connection rather than a
 * warning: the operator chose to import the agent, and an alarming tone about
 * their own decision teaches them to ignore the line.
 *
 * Here rather than in the composer so the one place that owns this feature's
 * words owns this one too, beside the reason the agent's controls are absent.
 */
export function externalAudienceNotice(agentDisplayName: string): string {
  return `Messages here are sent to the instance that shares ${agentDisplayName}, where its operator can read them.`;
}

/**
 * The line under the new-chat greeting for an imported agent: whose it is and
 * where it runs. The sandboxed agent's line has the same place and job.
 */
export function newChatRemoteAgentNote(installationName: string): string {
  return `Shared with you from ${installationName}: it runs on their instance.`;
}

// ---------------------------------------------------------------------------
// A shared chat: another instance talks to an agent that runs HERE
// ---------------------------------------------------------------------------
//
// A SHARED CHAT IS A TEAM CHAT (operator, 2026-09-21). The owner of this
// instance talks to their agent in it like in any chat, and what the agent
// says stays here. The other side sees only what the agent SENDS them with its
// `teammate` tool, which the chat draws as the team-chat card it always had.
// Their messages arrive as `remote_peer` rows under the name their instance
// claims for them, with what THIS instance calls the connection beside it.

/**
 * Does this session key have the shape the runtime mints for a chat another
 * instance started: `agent:<id>:a2a:<16 hex>` (`a2aHostedSessionKey` in
 * `runtime/src/a2a/conversation/admission.ts`)?
 *
 * Only that module mints the shape, and the page's own keys are
 * `agent:<id>:aa:<uuid>`, so the shape is the whole of what the page can know:
 * it has no store to ask. The second half of "shared" is the caller's: the
 * key's agent must run HERE. An importer's chat with a shared agent lives under
 * that agent's own id and is remote, never one of these.
 */
const A2A_HOSTED_KEY_DIGEST = /^[0-9a-f]{16}$/;

export function isA2aHostedSessionKey(sessionKey: string | null | undefined): boolean {
  if (!sessionKey) return false;
  const parts = sessionKey.split(":");
  return (
    parts.length === 4 &&
    parts[0] === "agent" &&
    Boolean(parts[1]) &&
    parts[2] === "a2a" &&
    A2A_HOSTED_KEY_DIGEST.test(parts[3])
  );
}

/**
 * What to call a person on another instance who has given no name.
 *
 * The runtime presents an unnamed person as "Remote Operator" where it converts
 * their message (`presentRemoteAuthorName` in
 * `runtime/src/sessions/remote-author.ts`) and stores that, so a new row needs
 * nothing from the page. Rows stored before it did carry the wire's role word,
 * "Operator", which is also what this instance's own person may be called, and a
 * chat held two of them (operator, 2026-09-21: "'Remote Operator' (until we
 * have the name)"). The old word is read as "no name given". It is the other
 * side's constant and not a person's words, so matching it is not gating on a
 * language.
 */
export const REMOTE_OPERATOR_NAME = "Remote Operator";
export const A2A_OLD_LOCAL_HUMAN_FALLBACK_NAME = "Operator";

/**
 * Is this team-chat record the agent's SEND to the other side of a shared chat?
 *
 * The runtime's rule, from `runtime/src/a2a/conversation/peer-send.ts`: an
 * outgoing record whose sender AND recipient session are the shared chat's own
 * key. The local teammate path refuses a send that targets the calling session
 * before anything is recorded, so no other row can look like it. The record
 * names this chat's agent at both ends and carries no author from the other
 * instance, because none of the author kinds means "the other instance": who it
 * went to is the chat's own connection (`HostedChatView.otherSideName`).
 */
export function isA2aPeerSendRecord(
  record: { direction?: string; fromSessionKey?: string; toSessionKey?: string } | undefined,
): boolean {
  return (
    record?.direction === "outgoing" &&
    record.fromSessionKey === record.toSessionKey &&
    isA2aHostedSessionKey(record.fromSessionKey)
  );
}

/** Under a send to the other side, where a local send links the conversation it went to. */
export const A2A_PEER_SEND_ROUTE_LABEL = "sent to the other installation";

/**
 * The peer a shared chat belongs to, read off its newest row from the other
 * instance, or null when no loaded row carries one. One chat is one connection,
 * so any row answers. The transfer wake counts: it is this instance's own row,
 * and the `peerId` on it is the connection the files came over.
 */
export function a2aSharedChatPeerId(
  messages: readonly { remotePeer?: { author?: { peerId?: string } } }[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const peerId = messages[index]?.remotePeer?.author?.peerId;
    if (peerId) return peerId;
  }
  return null;
}

/**
 * The quiet line above the composer of a shared chat. ONE LINE, and no list of
 * names (operator, 2026-09-23): with one other side it names that connection;
 * in a team room, with more than one, it says "Multiple users" in the same
 * sentence shape rather than naming or counting them.
 */
export function sharedChatComposerNotice(agentDisplayName: string, otherSideName: string, otherSideCount = 1): string {
  const who = otherSideCount > 1 ? "Multiple users" : otherSideName;
  return `You are talking to ${agentDisplayName}. ${who} ${otherSideCount > 1 ? "see" : "sees"} only what it sends them.`;
}

/**
 * What the chat draws for a set of files that moved between two instances.
 *
 * The runtime writes one typed entry per set per state, `a2a-transfer`, with a
 * frozen `data.a2aTransfer` (`runtime/src/a2a/files/transfer-notice.ts`). The
 * chat draws the three a person may be waiting on, which are the three the
 * runtime wakes an agent for: files that arrived here, files that did not, and
 * files of ours that did not get there. The other states are progress and draw
 * nothing, as every state did before this card existed.
 *
 * THE SENTENCE IS THE RUNTIME'S, as written. It is composed on this instance
 * from a count, a size, a folder this instance chose and a token from a closed
 * vocabulary, so nothing in it is anybody else's words, and it is what the chat
 * already showed for these three. `data` only decides WHETHER to draw, and
 * where the files are. A file's name on the receiving side is the other
 * instance's words and never enters an entry: the way to see what arrived is to
 * open the folder.
 *
 * THE LINK NEEDS THE WORKSPACE, WHICH ONLY THE ENTRY CAN SAY. `folder` is
 * relative to a workspace the runtime picks by rule (the chat's project, else
 * the chat agent's own, else the default agent's:
 * `runtime/src/a2a/files/transfer-destination.ts`), and that rule reads state
 * the page does not hold and that can change after the files landed. The
 * receiver's entry carries the rule's answer as `workspaceId` beside `folder`
 * (`withA2aTransferWorkspace`), absent when the rule had none. So the link is
 * drawn only when the entry says `workspaceId`, and the sentence stands alone
 * when it does not. The page never guesses a workspace.
 */
export const A2A_TRANSFER_ENTRY_TYPE = "a2a-transfer";

/**
 * A message this side sent that could not be announced to the other
 * installation.
 *
 * UNLIKE `a2a-delivery-failed`, nothing went wrong with the message: it is a
 * finished task here and the other installation collects it on its next check
 * in. The entry exists because without it the chat showed the outgoing row with
 * nothing beside it, and the agent had already said it was done.
 *
 * THE SENTENCE IS THE RUNTIME'S, as written, the way the transfer entry's is: it
 * is composed on this instance from nobody else's words. `data` carries the
 * reason as a token for a surface that wants to say it differently.
 */
export const A2A_UNDELIVERED_ENTRY_TYPE = "a2a-undelivered";

/** Somebody from another installation joined this hosted chat with an invite (the team room). */
export const A2A_CHAT_JOINED_ENTRY_TYPE = "a2a-chat-joined";

export type A2aTransferCardNotice = {
  side: "receiver" | "sender";
  state: "arrived" | "failed";
  /** Receiver only, and only when the entry names BOTH: where the files are. */
  folderLink?: { workspaceId: string; folder: string };
};

function transferCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export function a2aTransferCardNotice(
  system: { type: string; data?: Record<string, unknown> } | undefined,
): A2aTransferCardNotice | null {
  if (system?.type !== A2A_TRANSFER_ENTRY_TYPE) return null;
  const raw = system.data?.a2aTransfer;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const side = row.side;
  const state = row.state;
  if (side !== "receiver" && side !== "sender") return null;
  if (state !== "arrived" && state !== "failed") return null;
  if (side === "sender" && state !== "failed") return null;
  // A set's entry, which counts its files. Anything else under this type is not one.
  if (typeof row.set !== "string" || transferCount(row.filesTotal) === 0) return null;
  // Where the runtime's own sentence says where: everything arrived, or some of it did.
  const somethingLanded = side === "receiver" && (state === "arrived" || transferCount(row.filesDone) > 0);
  const folder = somethingLanded && typeof row.folder === "string" ? row.folder.trim() : "";
  const workspaceId = typeof row.workspaceId === "string" ? row.workspaceId.trim() : "";
  return { side, state, ...(folder && workspaceId ? { folderLink: { workspaceId, folder } } : {}) };
}

/** The `workspace://` address of a folder, for the chat's one workspace-link renderer. */
export function a2aTransferFolderHref(link: { workspaceId: string; folder: string }): string {
  const path = link.folder.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `workspace://${encodeURIComponent(link.workspaceId)}/${path}`;
}
