import { Type } from "@sinclair/typebox";
import { A2A_IMPORT_UNAVAILABLE_REASONS } from "../../../a2a/contract.js";
import { A2A_GRANT_DIRECTIONS, A2A_GRANT_STATES } from "../../../canon/a2a-grant-state.js";
import { NonEmptyString } from "./primitives.js";

/**
 * The A2A agent-sharing operator surface, as schemas.
 *
 * The method names, the management tool and the card shapes live beside these
 * in `runtime/src/a2a/contract.ts`; this file is only what goes on the wire.
 * Shaped after `./devices.ts`, which is the closest existing surface: a pairing
 * family with a list, an approve that takes a human's decision, a reject and a
 * remove, all `additionalProperties: false`.
 *
 * ONE RULE RUNS THROUGH ALL OF IT. A pairing code never appears in a params
 * schema except on `a2a.pair.approve`, and never appears in a result schema
 * except on `a2a.pair.code`. Those are the two calls only an authenticated
 * person may make. Every other result here is safe to render in a card, hand to
 * a tool or write into a transcript, and the schemas are where that is easiest
 * to check: if a code appears in a third place, it is visible in this file.
 */

const GrantDirection = Type.String({ enum: [...A2A_GRANT_DIRECTIONS] });
const GrantState = Type.String({ enum: [...A2A_GRANT_STATES] });

/** Epoch milliseconds, matching every other timestamp in this family. */
const Timestamp = Type.Integer({ minimum: 0 });

// ---------------------------------------------------------------------------
// Shared row shapes
// ---------------------------------------------------------------------------

/**
 * A peer, as the operator surface sees it.
 *
 * `keyId` is the identity and is shown so two peers with the same label can be
 * told apart; the public key itself is not here, because nothing in the UI or a
 * tool needs it and it is the one field that invites a caller to "just use this
 * key" somewhere the store has not approved.
 */
export const A2aPeerRowSchema = Type.Object(
  {
    peerId: NonEmptyString,
    keyId: NonEmptyString,
    label: Type.Optional(Type.String()),
    isSelf: Type.Boolean(),
    createdAtMs: Timestamp,
  },
  { additionalProperties: false },
);

export const A2aPublicationRowSchema = Type.Object(
  {
    publicationId: NonEmptyString,
    hostPeerId: NonEmptyString,
    hostAgentId: NonEmptyString,
    /** True when this instance is the host, i.e. it is one of ours. */
    isLocal: Type.Boolean(),
    /**
     * The name on the SHARE CARD, authored for the people this link is sent to
     * (operator ruling, 2026-09-20). Never the name its owning operator uses
     * privately, and never derived from the agent's configuration.
     */
    displayName: Type.Optional(Type.String()),
    /** The light description on the same card, authored the same way. */
    description: Type.Optional(Type.String()),
    /**
     * THE LINK an operator sends somebody, carrying an unguessable token.
     *
     * Present for one of OURS once it has been published with a token and this
     * instance has a public URL; absent for a peer's publication, where the
     * link is theirs to give out and not ours to show back.
     */
    shareUrl: Type.Optional(Type.String()),
    /**
     * A path on THIS instance for the imported picture, beginning with a slash.
     *
     * Only for a peer's publication whose picture this instance has fetched and
     * kept. Never an absolute URL: the browser must not be handed an address on
     * somebody else's host.
     */
    avatarPath: Type.Optional(Type.String()),
    /**
     * Which project this publication's conversations belong to, chosen by the
     * PUBLISHER. Absent means the instance's default project, resolved where a
     * conversation is filed rather than stamped here. A peer never names it.
     */
    projectId: Type.Optional(NonEmptyString),
    /**
     * The A2A PROTOCOL endpoint, where JSON-RPC goes once there is a grant.
     *
     * NOT the share link, which is `shareUrl` above; the two were one field
     * until the link became a token. Optional for one reason only -- an
     * instance with no public URL configured has no address to give, and saying
     * so is better than inventing one.
     */
    cardUrl: Type.Optional(Type.String()),
    createdAtMs: Timestamp,
  },
  { additionalProperties: false },
);

export const A2aGrantRowSchema = Type.Object(
  {
    grantId: NonEmptyString,
    direction: GrantDirection,
    /**
     * The peer this grant names, or the reserved literal `@open`.
     *
     * An open publication's grant has no peer behind it: it is one approval, by
     * the operator, for anybody. `granteeKind` beside it is what lets a page
     * render that truthfully instead of putting `@open` in a peer column.
     */
    granteePeerId: NonEmptyString,
    granteeKind: Type.String({ enum: ["peer", "open"] }),
    publicationId: NonEmptyString,
    state: GrantState,
    approvedAtMs: Type.Optional(Timestamp),
    revokedAtMs: Type.Optional(Timestamp),
    createdAtMs: Timestamp,
    /**
     * Where the other instance is called back, on a grant approved for it: the
     * address its signed request carried and its person was shown before
     * approving. The page names an unlabelled connection by its host, since
     * the asking side sends no name for itself. Not a secret, for the reason
     * the request row's field gives.
     */
    returnOrigin: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

/**
 * A pending request, without its secret.
 *
 * `attempts` and `expiresAtMs` are here because a person deciding whether to
 * ask the other side to read the code again needs both. The code and its
 * commitment are NOT here on either side: the requester's own code comes back
 * only from `a2a.pair.code`.
 */
export const A2aPairingRequestRowSchema = Type.Object(
  {
    requestId: NonEmptyString,
    direction: GrantDirection,
    granteePeerId: NonEmptyString,
    /**
     * The publication asked for, on a request made OF us. EMPTY on a request WE
     * made: what the other side said about itself names no publication row
     * until its proof verifies, so there is none to point at.
     */
    publicationId: Type.String(),
    /**
     * A request WE made: where the pasted link led, as an origin, and the id of
     * the key that answered there. What was ASKED, unproved, and never a peer
     * this instance knows. The agent id the other side named is not here: a
     * share link names no agent, and it is their private word until they have
     * approved us.
     */
    askedOrigin: Type.Optional(NonEmptyString),
    askedKeyId: Type.Optional(Type.String()),
    attempts: Type.Integer({ minimum: 0 }),
    /**
     * What `attempts` is counting towards. On the wire because a page showing
     * "2 wrong codes" cannot tell a person whether to slow down or start again
     * without it, and because the limit is a runtime constant the UI must not
     * keep its own copy of.
     */
    maxAttempts: Type.Integer({ minimum: 1 }),
    createdAtMs: Timestamp,
    expiresAtMs: Timestamp,
    /** True when this side holds the code, i.e. we are the requester. */
    holdsCode: Type.Boolean(),
    /**
     * WHERE THE ASKING INSTANCE MAY BE CALLED BACK, on an incoming request.
     *
     * On the wire because the approving person has to be told what they are
     * agreeing to: approving also lets this instance send later messages in
     * those conversations back to this address. Absent means the other
     * instance gave none, which is legitimate -- it can still hold a
     * conversation, because answers inside a task travel on its own outbound
     * exchange -- and the page says which of the two it is.
     *
     * Not a secret: it was in a signed request body and it is a public URL.
     */
    returnOrigin: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const A2aImportedAgentRowSchema = Type.Object(
  {
    /** The canonical LOCAL agent id. Stable for the life of the import. */
    localAgentId: NonEmptyString,
    grantId: NonEmptyString,
    /** Empty when the chain behind the registration is broken; `reason` says so. */
    peerId: Type.String(),
    publicationId: Type.String(),
    /**
     * Registration existence and dispatch eligibility are separate claims: a
     * revoked, unapproved or unreachable import is still listed, with this
     * false and a reason beside it.
     */
    dispatchable: Type.Boolean(),
    /** Owned by `a2a/contract.ts`, so the page and the runtime read one list. */
    reason: Type.Optional(Type.String({ enum: [...A2A_IMPORT_UNAVAILABLE_REASONS] })),
    createdAtMs: Timestamp,
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Publishing one of this instance's own agents
// ---------------------------------------------------------------------------

export const A2aPublishParamsSchema = Type.Object(
  {
    /** A locally registered agent id. An imported agent cannot be re-published. */
    agentId: NonEmptyString,
    /**
     * The name on the share card. Mutable, never identity. The empty string
     * clears it, which shows the neutral name rather than anything internal.
     */
    displayName: Type.Optional(Type.String()),
    /** The description on the share card. The empty string clears it. */
    description: Type.Optional(Type.String()),
    /**
     * Mint a new link, so the one already given out stops working.
     *
     * Absent keeps the link, so an operator fixing a typo in the description
     * does not silently break a link somebody is holding.
     */
    newLink: Type.Optional(Type.Boolean()),
    /**
     * The publisher's choice of project for this agent's conversations.
     * Null clears it back to the instance's default; absent leaves it alone.
     */
    projectId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  },
  { additionalProperties: false },
);

export const A2aPublishResultSchema = Type.Object(
  {
    publication: A2aPublicationRowSchema,
    /** The URL the operator sends to the other person. Carries the share token. */
    shareUrl: NonEmptyString,
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// The card behind a pasted link
// ---------------------------------------------------------------------------

/**
 * One share card, in the shape every surface renders.
 *
 * NO A2A IN THE UI. The runtime fetches, sanitises and stores; this is the
 * native result, with a LOCAL path for the picture and a name that is always
 * present. A component that received a peer's JSON would be a component that
 * had to know this protocol.
 */
export const A2aShareCardSchema = Type.Object(
  {
    /** Always present: a neutral name when the other operator wrote none. */
    displayName: NonEmptyString,
    description: Type.Optional(Type.String()),
    /** A path on THIS instance, beginning with a slash. Never a peer's URL. */
    avatarPath: Type.Optional(Type.String()),
    /**
     * False when the other instance could not be reached or answered with
     * something this build cannot read. The page still offers to ask.
     */
    fetched: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Look at the card behind a pasted link before asking for access.
 *
 * DISCLOSES NOTHING AND GRANTS NOTHING. It is one GET by this instance's
 * runtime, through the outbound destination guard, at an address its own person
 * pasted. Management rather than confirmation, so the page may call it the
 * moment a link is pasted and an agent may call it too.
 */
export const A2aSharePreviewParamsSchema = Type.Object({ url: NonEmptyString }, { additionalProperties: false });

export const A2aSharePreviewResultSchema = Type.Object(
  {
    card: A2aShareCardSchema,
    /** The link, echoed as the runtime parsed it, so the page asks with the same one. */
    url: NonEmptyString,
  },
  { additionalProperties: false },
);

/**
 * Unpublishing revokes every live export grant for the publication.
 *
 * It does not delete the row: grants and conversations reference it, and
 * `docs/access.md` keeps removal separate from revocation. The result says how
 * many grants ended so the operator sees the blast radius they just caused.
 */
export const A2aUnpublishParamsSchema = Type.Object({ publicationId: NonEmptyString }, { additionalProperties: false });

export const A2aUnpublishResultSchema = Type.Object(
  { publicationId: NonEmptyString, revokedGrants: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

export const A2aPublicationListParamsSchema = Type.Object({}, { additionalProperties: false });

export const A2aPublicationListResultSchema = Type.Object(
  { publications: Type.Array(A2aPublicationRowSchema) },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Pairing, requester side
// ---------------------------------------------------------------------------

/**
 * Start a request from a URL the other person sent.
 *
 * The URL is all the operator has and all they should need: the runtimes
 * exchange keys and prove possession from there. There is deliberately no way
 * to pass a peer key here -- a key that arrived by any route other than the
 * peer signing with it is a key nobody proved.
 */
export const A2aPairRequestParamsSchema = Type.Object(
  {
    /** The published agent's HTTPS URL, as pasted. */
    url: NonEmptyString,
    /** Our own name for the peer, for the connections list. */
    label: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/**
 * The code is NOT here.
 *
 * The person starting the request has to read it out, and they get it from
 * `a2a.pair.code`, which is a separate authenticated call. Returning it from
 * the start would put it in whatever logged or cached this response.
 */
export const A2aPairRequestResultSchema = Type.Object(
  {
    /**
     * The request, and NO peer and NO publication. Neither row exists yet:
     * nothing the other side said about itself is written until its proof
     * verifies, so there is nothing of that kind to send.
     */
    request: A2aPairingRequestRowSchema,
    /**
     * Where the pasted link led, as an origin, echoed back. Always present: a
     * person pasted it a moment ago, and a page that has to show which address
     * it asked should not have to handle an absent field it knows cannot
     * happen.
     */
    cardUrl: NonEmptyString,
  },
  { additionalProperties: false },
);

/**
 * Read the code for one of OUR outgoing requests.
 *
 * The only result schema in this family that carries a secret, and the only
 * call besides `approve` that a tool may never make. Formatted for reading
 * aloud; `expiresAtMs` is here so the UI can say how long is left rather than
 * showing a code that has already died.
 */
export const A2aPairCodeParamsSchema = Type.Object({ requestId: NonEmptyString }, { additionalProperties: false });

export const A2aPairCodeResultSchema = Type.Object(
  {
    requestId: NonEmptyString,
    /** Grouped for a person to read out, e.g. `AB3K9-7QMZP`. */
    code: NonEmptyString,
    expiresAtMs: Timestamp,
  },
  { additionalProperties: false },
);

/**
 * Ask the peer whether a person over there has approved yet. IMPORTS NOTHING.
 *
 * What the page runs on a beat while a code is on screen. `approved` here means
 * "they say yes"; it is not an import and it carries no roster row, because on
 * this side an import waits for our own person to confirm that the other person
 * told them the code was accepted. The peer's display name is not reported: it
 * is the other side's text and arrives with the confirm, on the row.
 */
export const A2aPairPollParamsSchema = Type.Object({ requestId: NonEmptyString }, { additionalProperties: false });

export const A2aPairPollResultSchema = Type.Object(
  { state: Type.String({ enum: ["approved", "pending"] }) },
  { additionalProperties: false },
);

/**
 * Our person confirms the other person accepted the code, and the import lands.
 *
 * A PERSON ONLY, beside `a2a.pair.code` and `a2a.pair.approve`. The runtime
 * asks the peer again rather than trusting anything the caller says, and the
 * answer has to carry the key the request reply carried.
 *
 * Safe to call repeatedly: an already-claimed request answers with the
 * registration it already made rather than a second one.
 */
export const A2aPairClaimParamsSchema = Type.Object(
  {
    requestId: NonEmptyString,
    /**
     * The project the person is in. The imported agent is filed there; absent
     * files it in the instance's default project. An agent already imported
     * keeps the project it has.
     */
    projectId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const A2aPairClaimResultSchema = Type.Object(
  {
    state: Type.String({ enum: ["approved", "pending"] }),
    imported: Type.Optional(A2aImportedAgentRowSchema),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Pairing, both sides
// ---------------------------------------------------------------------------

export const A2aPairListParamsSchema = Type.Object(
  { direction: Type.Optional(GrantDirection) },
  { additionalProperties: false },
);

export const A2aPairListResultSchema = Type.Object(
  {
    requests: Type.Array(A2aPairingRequestRowSchema),
    peers: Type.Array(A2aPeerRowSchema),
    publications: Type.Array(A2aPublicationRowSchema),
  },
  { additionalProperties: false },
);

export const A2aPairGetParamsSchema = Type.Object({ requestId: NonEmptyString }, { additionalProperties: false });

export const A2aPairGetResultSchema = Type.Object(
  {
    request: A2aPairingRequestRowSchema,
    /** A request made OF us only. A request WE made has neither row yet. */
    peer: Type.Optional(A2aPeerRowSchema),
    publication: Type.Optional(A2aPublicationRowSchema),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Pairing, owner side
// ---------------------------------------------------------------------------

/**
 * Approve a pending request with the code the other person read out.
 *
 * `code` is a plain string rather than a non-empty one on purpose: an empty box
 * is a wrong code, not a malformed request, and it must cost an attempt and
 * read exactly like every other wrong code. Refusing it at the schema would
 * tell a caller something the handler is careful not to.
 */
export const A2aPairApproveParamsSchema = Type.Object(
  { requestId: NonEmptyString, code: Type.String() },
  { additionalProperties: false },
);

export const A2aPairApproveResultSchema = Type.Object(
  { grant: A2aGrantRowSchema, peer: A2aPeerRowSchema, publication: A2aPublicationRowSchema },
  { additionalProperties: false },
);

export const A2aPairRejectParamsSchema = Type.Object({ requestId: NonEmptyString }, { additionalProperties: false });

export const A2aPairRejectResultSchema = Type.Object({ requestId: NonEmptyString }, { additionalProperties: false });

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export const A2aPeerListParamsSchema = Type.Object({}, { additionalProperties: false });

export const A2aPeerListResultSchema = Type.Object(
  { peers: Type.Array(A2aPeerRowSchema), grants: Type.Array(A2aGrantRowSchema) },
  { additionalProperties: false },
);

/**
 * This instance's own name for a connection.
 *
 * Trimmed, and null or empty clears it so the page names the connection by its
 * host again. The length bound is the runtime's (`a2a/peer-text.ts`) and is not
 * restated here; a name over it is refused with `invalid_label`. This
 * instance's own row, or a peer it does not know, is `unknown_peer`. The name
 * is never sent to the other side.
 */
export const A2aPeerRenameParamsSchema = Type.Object(
  { peerId: NonEmptyString, label: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);

export const A2aPeerRenameResultSchema = Type.Object({ peer: A2aPeerRowSchema }, { additionalProperties: false });

/**
 * End one grant. Terminal, idempotent, and narrower than it may look: the
 * peer's other grants and the opposite-direction grant of a reciprocal pair are
 * untouched, and nothing already delivered comes back.
 */
export const A2aGrantRevokeParamsSchema = Type.Object({ grantId: NonEmptyString }, { additionalProperties: false });

export const A2aGrantRevokeResultSchema = Type.Object({ grant: A2aGrantRowSchema }, { additionalProperties: false });

export const A2aImportedListParamsSchema = Type.Object({}, { additionalProperties: false });

export const A2aImportedListResultSchema = Type.Object(
  {
    imported: Type.Array(A2aImportedAgentRowSchema),
    peers: Type.Array(A2aPeerRowSchema),
    publications: Type.Array(A2aPublicationRowSchema),
  },
  { additionalProperties: false },
);

/**
 * Remove a local registration.
 *
 * Separate from revoking, per `docs/access.md`: revoking ends the authority and
 * leaves the row visible with its state; removing takes the roster row away.
 * Removing does not re-create itself from incoming traffic, and it is not an
 * implicit approval to pair again.
 */
export const A2aImportedRemoveParamsSchema = Type.Object(
  { localAgentId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aImportedRemoveResultSchema = Type.Object(
  { localAgentId: NonEmptyString, revokedGrant: Type.Boolean() },
  { additionalProperties: false },
);

/**
 * Fetch an imported agent's card again, because somebody asked.
 *
 * The result carries the card whatever happened, with `fetched` saying whether
 * this refresh reached the other installation. A caller that read `ok` and
 * discarded the card on a failed fetch would blank a name the operator already
 * approved; what is on the row is what stays.
 */
export const A2aImportedRefreshParamsSchema = Type.Object(
  { localAgentId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aImportedRefreshResultSchema = Type.Object(
  { localAgentId: NonEmptyString, card: A2aShareCardSchema },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Open publications: the second admission class
// ---------------------------------------------------------------------------

/**
 * The caps, on the wire, in the same twelve names the row carries.
 *
 * Integers with a floor of one and no ceiling stated here: the ceilings are the
 * runtime's, and a copy of them in a schema would be a second owner that goes
 * stale the day an operator decision moves one. The handler refuses an
 * out-of-range value with `invalid_settings` and names the field.
 *
 * THREE OF THEM ARE NULLABLE AND NULL MEANS UNLIMITED. The daily allowance, the
 * per-conversation turn cap and the retention window are the operator's choice
 * rather than the platform's default (operator ruling, 2026-09-20), so the wire
 * has to be able to say "no limit" and to tell that apart from "unset". The
 * other nine are flood, concurrency and runaway guards: adjustable, never
 * absent, so a null is refused for them.
 */
const OpenCapInteger = Type.Integer({ minimum: 1 });

/** A limit the operator chose, or null because they were asked and said no. */
const OpenLimitInteger = Type.Union([OpenCapInteger, Type.Null()]);

export const A2aOpenCapsSchema = Type.Object(
  {
    turnsPerConversation: OpenLimitInteger,
    turnsPerMinutePerConversation: OpenCapInteger,
    newConversationsPerHourPerAddress: OpenCapInteger,
    concurrentConversations: OpenCapInteger,
    newConversationsPerMinute: OpenCapInteger,
    turnsPerMinute: OpenCapInteger,
    concurrentStreams: OpenCapInteger,
    concurrentStreamsPerAddress: OpenCapInteger,
    roundTripCeiling: OpenCapInteger,
    streamDeadlineMs: OpenCapInteger,
    dailyAllowance: OpenLimitInteger,
    retentionDays: OpenLimitInteger,
  },
  { additionalProperties: false },
);

/** What the page shows an operator about a link they opened. */
export const A2aOpenCountersSchema = Type.Object(
  {
    conversations: Type.Integer({ minimum: 0 }),
    turnsUsed: Type.Integer({ minimum: 0 }),
    refusals: Type.Integer({ minimum: 0 }),
    lastRefusalReason: Type.Optional(Type.String()),
    lastRefusalAtMs: Type.Optional(Timestamp),
  },
  { additionalProperties: false },
);

/**
 * One open publication.
 *
 * THE TOKEN IS NOT HERE AND NEITHER IS ITS HASH. Only whether a link exists,
 * because that is the whole of what a page needs to decide what to show. The
 * address is handed back once by `a2a.open.confirm` and once by
 * `a2a.open.rotate`, and an operator who loses it rotates.
 */
export const A2aOpenPublicationRowSchema = Type.Object(
  {
    publicationId: NonEmptyString,
    /** The local agent behind it, so a page need not join two lists. */
    hostAgentId: NonEmptyString,
    state: Type.String({ enum: ["pending", "open", "suspended"] }),
    /** True once a person has confirmed it and an address exists. */
    hasLink: Type.Boolean(),
    grantId: Type.Optional(NonEmptyString),
    caps: A2aOpenCapsSchema,
    counters: A2aOpenCountersSchema,
    originAllowlist: Type.Array(Type.String()),
    /** True when the stored list will not read, which is not the same as empty. */
    originAllowlistUnreadable: Type.Boolean(),
    visitorNotice: Type.Optional(Type.String()),
    restoreWithheldTools: Type.Boolean(),
    suspensionReason: Type.Optional(Type.String({ enum: ["operator", "not_sandboxed"] })),
    suspendedAtMs: Type.Optional(Timestamp),
    allowanceWindowStartedAtMs: Type.Optional(Timestamp),
    openedAtMs: Type.Optional(Timestamp),
    /**
     * Whether the agent behind it answers `sandboxed` RIGHT NOW.
     *
     * Resolved on every read rather than stored, because an operator can take an
     * agent out of the jail at any moment and a column would record a fact that
     * stopped being true with nothing to tell the row. It is what lets the page
     * show its control disabled with a reason rather than letting a person click
     * something that will refuse.
     */
    eligible: Type.Boolean(),
    createdAtMs: Timestamp,
    updatedAtMs: Timestamp,
  },
  { additionalProperties: false },
);

/** What a person may change. Every field optional; absent leaves it alone. */
export const A2aOpenSettingsSchema = Type.Object(
  {
    ...Type.Partial(A2aOpenCapsSchema).properties,
    originAllowlist: Type.Optional(Type.Array(Type.String())),
    /** Null clears it. */
    visitorNotice: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    restoreWithheldTools: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/**
 * Open one, in a single call, and get the address back once.
 *
 * The terms named here are the three business limits and the two browser-facing
 * settings, which are the questions the skill tells an agent to ASK before it
 * opens anything. The nine guards take their defaults and are adjustable
 * afterwards, because an agent proposing a per-minute flood threshold teaches a
 * person nothing and widens what a model can be argued into asking for.
 *
 * An omitted limit is left off, and an explicit null is the same thing said
 * deliberately.
 */
export const A2aOpenCreateParamsSchema = Type.Object(
  {
    publicationId: NonEmptyString,
    dailyAllowance: Type.Optional(OpenLimitInteger),
    turnsPerConversation: Type.Optional(OpenLimitInteger),
    retentionDays: Type.Optional(OpenLimitInteger),
    originAllowlist: Type.Optional(Type.Array(Type.String())),
    visitorNotice: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/**
 * THE ADDRESS IS HERE, ONCE, AND ONLY WHEN THIS CALL OPENED THE LINK.
 *
 * `opened` is false on an instance that set `a2a.open.requireConfirmation`:
 * there is a pending proposal and a person has still to click, so there is no
 * address yet and the field is absent. Everywhere else it is true and `url`
 * carries the credential, which is not stored and not recoverable from the row.
 */
export const A2aOpenCreateResultSchema = Type.Object(
  {
    open: A2aOpenPublicationRowSchema,
    opened: Type.Boolean(),
    url: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

/**
 * A person opens it, and this is the ONE result in this family that carries a
 * secret.
 *
 * Beside `a2a.pair.code`, and for the same reason: only the hash is stored, so
 * this response and the one from `a2a.open.rotate` are the only two places the
 * address ever exists. A caller that does not show it to the person in front of
 * it has lost the link, and the answer to that is to rotate.
 */
export const A2aOpenConfirmParamsSchema = Type.Object(
  {
    publicationId: NonEmptyString,
    /**
     * The `updatedAtMs` the page read, required.
     *
     * `prepare` is management authority and replaces a pending proposal's terms,
     * so between the page reading the card and the operator clicking it, an
     * agent could change the allowance, the retention, the allowlist and the
     * notice. This makes the card mean what it says: if the row moved, the call
     * is refused and the page reads it again.
     */
    expectedUpdatedAtMs: Timestamp,
    settings: Type.Optional(A2aOpenSettingsSchema),
  },
  { additionalProperties: false },
);

export const A2aOpenConfirmResultSchema = Type.Object(
  {
    open: A2aOpenPublicationRowSchema,
    /** The address to send somebody. It contains the credential. */
    url: NonEmptyString,
  },
  { additionalProperties: false },
);

export const A2aOpenUpdateParamsSchema = Type.Object(
  { publicationId: NonEmptyString, settings: A2aOpenSettingsSchema },
  { additionalProperties: false },
);

export const A2aOpenUpdateResultSchema = Type.Object(
  { open: A2aOpenPublicationRowSchema },
  { additionalProperties: false },
);

export const A2aOpenListParamsSchema = Type.Object({}, { additionalProperties: false });

export const A2aOpenListResultSchema = Type.Object(
  { open: Type.Array(A2aOpenPublicationRowSchema) },
  { additionalProperties: false },
);

export const A2aOpenSuspendParamsSchema = Type.Object(
  { publicationId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aOpenSuspendResultSchema = Type.Object(
  { open: A2aOpenPublicationRowSchema },
  { additionalProperties: false },
);

export const A2aOpenResumeParamsSchema = Type.Object(
  { publicationId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aOpenResumeResultSchema = Type.Object(
  { open: A2aOpenPublicationRowSchema },
  { additionalProperties: false },
);

/** A new address. The old one stops working and its conversations end. */
export const A2aOpenRotateParamsSchema = Type.Object(
  { publicationId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aOpenRotateResultSchema = Type.Object(
  {
    open: A2aOpenPublicationRowSchema,
    url: NonEmptyString,
    /** Conversations the old address was holding, all of them now ended. */
    endedConversations: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/**
 * End it for good. The grant is revoked terminally and the row goes.
 *
 * Re-opening afterwards mints a fresh grant and a fresh address rather than
 * reviving an approval a person ended, which is what keeps `revoked` meaning
 * revoked.
 */
export const A2aOpenCloseParamsSchema = Type.Object({ publicationId: NonEmptyString }, { additionalProperties: false });

export const A2aOpenCloseResultSchema = Type.Object(
  { publicationId: NonEmptyString, revokedGrant: Type.Boolean() },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Chat invites: the team room's door
// ---------------------------------------------------------------------------

/**
 * One invite, as a page sees it. NO TOKEN AND NO DIGEST: the link exists in
 * exactly one response, the create, and a lost one is replaced by a new invite.
 */
export const A2aChatInviteRowSchema = Type.Object(
  {
    inviteId: NonEmptyString,
    sessionKey: NonEmptyString,
    publicationId: NonEmptyString,
    hostAgentId: Type.Optional(NonEmptyString),
    state: Type.String({ enum: ["live", "revoked", "expired", "used_up"] }),
    uses: Type.Integer({ minimum: 0 }),
    maxUses: Type.Optional(Type.Integer({ minimum: 1 })),
    expiresAtMs: Timestamp,
    revokedAtMs: Type.Optional(Timestamp),
    createdAtMs: Timestamp,
  },
  { additionalProperties: false },
);

/** Invite another connection into one hosted chat. A week and unlimited uses unless asked otherwise. */
export const A2aChatInviteCreateParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    expiresInDays: Type.Optional(Type.Integer({ minimum: 1 })),
    maxUses: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

export const A2aChatInviteCreateResultSchema = Type.Object(
  { invite: A2aChatInviteRowSchema, url: NonEmptyString },
  { additionalProperties: false },
);

export const A2aChatInviteListParamsSchema = Type.Object(
  { sessionKey: Type.Optional(NonEmptyString) },
  { additionalProperties: false },
);

export const A2aChatInviteListResultSchema = Type.Object(
  { invites: Type.Array(A2aChatInviteRowSchema) },
  { additionalProperties: false },
);

export const A2aChatInviteRevokeParamsSchema = Type.Object(
  { inviteId: NonEmptyString },
  { additionalProperties: false },
);

export const A2aChatInviteRevokeResultSchema = Type.Object(
  { invite: A2aChatInviteRowSchema },
  { additionalProperties: false },
);

/** Join a chat another installation hosts, from the link it gave. */
export const A2aChatJoinParamsSchema = Type.Object({ link: NonEmptyString }, { additionalProperties: false });

/** The new direct chat that now holds the conversation, and the agent it is with. */
export const A2aChatJoinResultSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    importedAgentId: NonEmptyString,
    agentName: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
