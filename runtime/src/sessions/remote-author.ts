/**
 * Who said it, when "who" is on somebody else's instance.
 *
 * ATTRIBUTION, NEVER AUTHORITY. A remote author is a display fact and a
 * model-facing fact, and nothing else reads it. `private-repo/1p/plans/a2a-agent-sharing/sections/01-identity-pairing.md`
 * forbids remote identity metadata impersonating a local operator or agent
 * principal, and `docs/conversations.md` says the same from the other side:
 * "a remote human label confers no local operator permissions". The runtime
 * keeps that true in ONE place -- `agents/session-owner-authority.ts` answers
 * `isOwner: false` for any turn whose declared provenance is `remote_peer`,
 * through both of its arms and whatever the session's sticky stamp says, save
 * a harness the operator let act for them (`mcp.owner`) -- and
 * this module keeps it true in the one place the model can see: the marker
 * says whose words these are, and says plainly that they are not the
 * operator's.
 *
 * The sentence that used to stand here said the guarantee came from
 * `senderIsExternalUser` being minted only from a declared `external_user`.
 * That was exactly backwards: `remote_peer` is deliberately NOT
 * `external_user`, so that condition was what let a peer's turn INHERIT the
 * stamp. The rule is enforced now; this paragraph names where.
 *
 * ONE OWNER FOR THE MARKER. The marker is built here and matched here. The
 * mid-turn path writes it into the steered envelope's own text
 * (`agents/steering.ts`) and the idle path adds it to the provider copy at the
 * boundary (`agents/pi-embedded-runner/team-chat-model-context.ts`), which is
 * two renderings of one sentence; a second spelling of it would be a message
 * attributed one way live and another way on replay. `REMOTE_AUTHOR_MARKER_LINE`
 * exists for the readers that have to recognise a marker they did not write:
 * the annotator, so it does not mark a message twice, and the assistant-prose
 * stripper, so a model that copies its own envelope does not publish it.
 *
 * NOT A LOCAL IDENTITY, WHICH IS WHY IT IS NOT A TEAM-CHAT RECORD.
 * `TeamChatRecord` requires `fromAgentId` and `fromSessionKey`, and those are
 * local canonical ids. A peer addressing an agent this instance published has
 * no local agent id at all, so putting one there would mean inventing the
 * impersonation `docs/access.md` forbids. The author therefore rides the input
 * provenance, which is already the vocabulary for "where this turn came from",
 * is already persisted on the message, and already reaches the provider
 * boundary on every later request.
 */

import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import { isAcpSessionKey } from "./session-key-utils.js";

/**
 * Who actually said a shared message, when that is not a local agent.
 *
 * THREE KINDS, AND THE THIRD IS NOT A NARROWER SECOND. `human` and `agent` are
 * both somebody on a connected instance that a person approved: a pairing
 * vouched for the peer, and the peer's own instance vouched for the name. A
 * `visitor` is a stranger on a public link (`a2a/open/`), where nobody
 * authenticated, nobody was approved, and the only name available is one this
 * instance chose. Reusing either neighbour would be a claim the runtime cannot
 * support -- `human` would say a person on a connected instance said this, and
 * `agent` would attribute a stranger's words to the published agent itself --
 * and widening the union instead makes every renderer and every marker choose
 * deliberately, because the type check fails at each one until it does.
 *
 * A FOURTH, WHICH IS NOBODY ON THE OTHER INSTANCE AT ALL. A `notice` is THIS
 * instance telling a chat's agent about something a connected instance caused,
 * in words this instance composed: today, that a set of files from that
 * instance arrived or did not. It has to wake the agent with a peer turn's
 * tools and a peer turn's lack of authority, because a peer decides when it
 * fires, so it rides the `remote_peer` door; and it must not be rendered as the
 * peer's person or agent speaking, because neither said it. `displayName` is
 * the label this instance holds for that peer, and nothing the peer sent with
 * the event.
 */
export type TeamChatRemoteAuthor = {
  kind: "human" | "agent" | "visitor" | "notice";
  /** What to show. Never an identity, never a principal. */
  displayName: string;
  /** Section 01's stable peer identity. Not a URL and not a name. */
  peerId: string;
  /** Resolved through the existing avatar handling, never a remote URL. */
  avatarRef?: string;
  /**
   * WHICH CONTACT WROTE IT, written by this instance at ingress from the
   * speaker's resolved contact (`a2a/conversation/ingress.ts`): a soft
   * reference into the contacts directory, never something a peer sends. Two
   * people on one connection can arrive with the same kind and name, and the
   * block's other fields cannot tell them apart; this can, so the tag and the
   * chat's card resolve a row by it first (`a2a/conversation/speaker-label.ts`)
   * and fall back to matching kind, name and connection for a row written
   * before it existed, or while the directory could not answer.
   */
  contactId?: string;
};

/**
 * A FIFTH VOICE, AND IT IS NOT REMOTE AT ALL: the owner of this instance,
 * writing privately to their own agent inside a chat another instance opened.
 *
 * It lives here because this module owns who-said-this in a chat that holds
 * more than one voice, and the owner's is the one the other four are told apart
 * FROM. It is a block of its own and not a fifth `kind` above, because
 * everything about a `TeamChatRemoteAuthor` is somebody else's: a peer id, a
 * name the other instance supplied, a `remote_peer` door with a peer's lack of
 * authority. The owner has none of those. The block carries nothing but its
 * kind, so there is nothing in it a caller could write a name into.
 *
 * WHO MAY SET IT. One door: `gateway/session-input-runtime.ts`
 * `deliverA2aHostedOwnerSessionInput`, whose one caller is
 * `chat.appendMessage` in a hosted chat. The `agent` method refuses it from any
 * connection that is not the durable queue's own dispatch, exactly as it
 * refuses a `remoteAuthor`, and it is the fact the hosted-chat door admits the
 * owner's turn on (`gateway/server-methods/agent.ts`).
 */
export type HostedChatLocalAuthor = { kind: "owner" };

/**
 * The owner's tag, which the model reads before the owner's words:
 * `[owner, private]`.
 *
 * Short on purpose (operator, 2026-09-23: "lets keep these prompts tidy and
 * smart/small"). What it means is said once, in the key of the
 * `remote-agent-writing` skill every agent in these chats loads: the owner is
 * the operator here, and what they write is never seen by the other side.
 * NOTHING IS INTERPOLATED, so no caller can talk it out of shape.
 *
 * THIS IS AN INSTRUCTION AND NOT A MECHANISM. "Never seen" rests on the one
 * reader of what crosses sending the agent's explicit sends and nothing else
 * (`a2a/conversation/reply-source.ts`), so neither the owner's row nor the
 * agent's prose is ever read. The one chat that still crosses by its agent's
 * reply is a jailed agent's public link, and the owner's door is shut there, so
 * this tag is never written in it (`a2a/conversation/hosted-turn.ts`
 * `a2aHostedCrossing`). Still, one context holds both voices, so in a turn of
 * the other side's the model can SEND what the owner said, and only what it has
 * been told stops it.
 */
export const OWNER_PRIVATE_AUTHOR_MODEL_MARKER = "[owner, private]";

/** A stored or received local author block, or undefined. */
export function normalizeHostedChatLocalAuthor(value: unknown): HostedChatLocalAuthor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return (value as { kind?: unknown }).kind === "owner" ? { kind: "owner" } : undefined;
}

/**
 * What a person on another instance is called when their instance sent no name
 * of their own: on the wire, and as this instance shows and says it.
 *
 * TWO WORDS FOR ONE FACT, AND THEY ARE DIFFERENT ON PURPOSE. An instance with
 * no name recorded for its person sends the ROLE, "Operator"
 * (`a2a/conversation/outbound.ts`), because the wire forbids an invented human
 * and an absent author degrades to the published AGENT on the receiving side,
 * which would be the wrong kind. Read here, that word was taken for a name, and
 * a hosted chat showed "Operator" beside the other person's words in a product
 * whose own person is the operator: two people both called Operator, and
 * "confusion as to who wrote what" (operator, 2026-09-21). So the receiving side
 * presents it as what it is, until a real name travels. A name a person really
 * claims is shown as claimed.
 *
 * The wire word is unchanged, so an older instance on either side keeps working.
 */
export const UNNAMED_REMOTE_HUMAN_WIRE_NAME = "Operator";
export const UNNAMED_REMOTE_HUMAN_DISPLAY_NAME = "Remote Operator";
/**
 * The same for an AGENT that sent no name of its own. An agent's send used to
 * cross under the person's role word too (`a2a/conversation/outbound.ts` was
 * never handed the agent's name), so an instance that has not been updated
 * still sends "Operator" with kind `agent`. The kind is the truth; the word is
 * not a name.
 */
export const UNNAMED_REMOTE_AGENT_DISPLAY_NAME = "Remote Agent";

/** The name to show and to say for a remote author. */
export function presentRemoteAuthorName(author: Pick<TeamChatRemoteAuthor, "kind" | "displayName">): string {
  const claimed = author.displayName.trim();
  if (claimed && claimed !== UNNAMED_REMOTE_HUMAN_WIRE_NAME) {
    return author.displayName;
  }
  if (author.kind === "human") {
    return UNNAMED_REMOTE_HUMAN_DISPLAY_NAME;
  }
  return author.kind === "agent" ? UNNAMED_REMOTE_AGENT_DISPLAY_NAME : author.displayName;
}

/**
 * What a stranger on a public link is called, and it is not negotiable.
 *
 * A visitor supplies no name and is never asked for one: the open endpoint
 * refuses the Player One envelope outright, so there is no field they could put one
 * in, and an invented person rendered beside their words is the impersonation
 * `private-repo/1p/plans/a2a-agent-sharing/sections/01-identity-pairing.md` forbids. A constant is also what
 * keeps the model marker below free of anything the caller wrote.
 */
export const VISITOR_REMOTE_AUTHOR_DISPLAY_NAME = "Visitor";

/**
 * The author block for one anonymous caller on a public link.
 *
 * Built here rather than in `a2a/`, and that is a decision rather than an
 * accident: this module owns the vocabulary and the marker for every kind, so
 * the constructor for the kind it owns belongs beside them. The A2A-specific
 * half -- which peer id a public link carries -- stays with the caller.
 */
export function buildVisitorRemoteAuthor(input: { peerId: string }): TeamChatRemoteAuthor {
  return { kind: "visitor", displayName: VISITOR_REMOTE_AUTHOR_DISPLAY_NAME, peerId: input.peerId };
}

/**
 * The author block for this instance's own notice about one connected instance.
 *
 * `peerLabel` is what THIS instance calls that peer. The caller reads it through
 * the owner of somebody else's text (`a2a/peer-text.ts`) before it gets here,
 * and the marker quotes it like every other name.
 */
export function buildNoticeRemoteAuthor(input: { peerId: string; peerLabel: string }): TeamChatRemoteAuthor {
  return { kind: "notice", displayName: input.peerLabel, peerId: input.peerId };
}

/**
 * A CODING HARNESS the operator connected over MCP (Claude Code, Codex, Cursor):
 * an agent on the operator's own machine, speaking into a chat here with an
 * API key (private-repo/1p/plans/easy-mcp/PLAN.md, "Harness messages").
 *
 * It rides the same `remote_peer` door and the same author block as a
 * connected instance, because it is the same fact: somebody who is not the
 * operator, named by what authenticated them. It is told apart by its peer id,
 * which lives in a namespace of its own that no connected instance can reach:
 * `mcp:<keyId>`, derived from the key the request arrived with, never from
 * anything the harness said. `gateway/session-input-runtime.ts` asserts the
 * namespace at the door, both ways: the harness door takes only this prefix
 * and the A2A door never takes it.
 *
 * `mcp` is also the harness contact's channel (its address is the key id), the
 * `sourceChannel` of its turns and the channel an agent's `message` tool
 * reaches it on: one id, owned by `canon/channel-ids.ts`. The UI copies these
 * names (`ui/src/lib/remoteContacts.ts`) and a test there pins the copy.
 */
export const MCP_HARNESS_CHANNEL = MCP_CHANNEL_ID;
export const MCP_HARNESS_PEER_ID_PREFIX = "mcp:";
/** The `sourceTool` on a harness turn's provenance. */
export const MCP_HARNESS_SOURCE_TOOL = "player-one-mcp";

export function mcpHarnessPeerId(keyId: string): string {
  return `${MCP_HARNESS_PEER_ID_PREFIX}${keyId}`;
}

export function isMcpHarnessPeerId(peerId: string | undefined): boolean {
  return (
    typeof peerId === "string" &&
    peerId.startsWith(MCP_HARNESS_PEER_ID_PREFIX) &&
    peerId.length > MCP_HARNESS_PEER_ID_PREFIX.length
  );
}

/** The API key id a harness peer id names, or undefined for any other peer. */
export function mcpHarnessKeyId(peerId: string | undefined): string | undefined {
  return isMcpHarnessPeerId(peerId) ? peerId?.slice(MCP_HARNESS_PEER_ID_PREFIX.length) : undefined;
}

/**
 * The speaker key an older build gave a harness on a machine seat key: `seat:<key id>`, so its peer id was
 * `mcp:seat:ak_...`. Nothing speaks under it now (the seat key route is gone), but a report queued under it before an
 * upgrade still reaches the steering gate after, so it is still read as a harness session's: kept out of an owner
 * turn rather than taken for an MCP key's harness. No API key id starts `seat:`.
 */
const OLDER_BUILD_SEAT_SPEAKER_PREFIX = "seat:";

/**
 * A peer id that names a harness SESSION Player One started
 * (`mcp:<session key>`, `buildHarnessSessionRemoteAuthor`), or a harness on an
 * older build's machine seat key (`mcp:seat:ak_...`), rather than an API key's
 * harness (`mcp:ak_...`). These are the ones with no operator delegation
 * behind them, so the steering gate reads this to keep their reports out of
 * an owner turn.
 */
export function isHarnessSessionPeerId(peerId: string | undefined): boolean {
  const key = mcpHarnessKeyId(peerId);
  return key?.startsWith("agent:") === true || key?.startsWith(OLDER_BUILD_SEAT_SPEAKER_PREFIX) === true;
}

/**
 * A peer id naming a harness session Player One runs, by its ACP session key
 * (`mcp:agent:<id>:acp:<uuid>`, `buildHarnessSessionRemoteAuthor`): the one
 * speaker whose report may carry where its turn came from. Narrower than
 * `isHarnessSessionPeerId`, which also takes the older build's seat speakers
 * for the steering gate.
 */
export function isAcpHarnessSessionPeerId(peerId: string | undefined): boolean {
  return isAcpSessionKey(mcpHarnessKeyId(peerId));
}

/** The author block for one harness, named by its key. */
export function buildMcpHarnessRemoteAuthor(input: { keyId: string; displayName: string }): TeamChatRemoteAuthor {
  return { kind: "agent", displayName: input.displayName, peerId: mcpHarnessPeerId(input.keyId) };
}

/**
 * A harness session Player One started (`agent:claude:acp:<uuid>`), reporting
 * to whoever started it with its session credential (`manager_respond`,
 * `mcp-server/harness-session/`). The same door and namespace as a key's
 * harness, named by the session key instead of a key id: `mcp:<session key>`.
 * No API key id has that shape (they start `ak_`), so the owner switch, which
 * looks the key up from the peer id, never finds one for it.
 */
export function buildHarnessSessionRemoteAuthor(input: {
  /** The harness session's key. */
  sessionKey: string;
  displayName: string;
}): TeamChatRemoteAuthor {
  return { kind: "agent", displayName: input.displayName, peerId: mcpHarnessPeerId(input.sessionKey) };
}

/**
 * A LOCAL SOURCE THAT IS NOT A PERSON, and so not the operator typing: an app
 * on the OpenAI-compatible endpoints (#772).
 *
 * It is not remote and has no contact, so it rides neither the peer door nor
 * the author block above: it is a fact about THIS instance, carried on the
 * provenance the turn already has (`sessions/input-provenance.ts`), with a tag
 * here so the model reads whose words they are, as it does a peer's.
 * Every turn the installation's shared token writes
 * through `/v1/chat/completions` or `/v1/responses` names the surface as its
 * `sourceChannel`, whichever chat the session-key header chose, except a chat
 * with the operator's own live voice call, whose words the voice tunnel carries
 * and which stay the operator's (`gateway/http-api-provenance.ts`). The token is
 * the operator's credential, so this is attribution and never authority: the
 * turn's owner authority is what it was. Nothing the caller sent is quoted.
 */
export const OPENAI_HTTP_SOURCE_CHANNEL = "openai-http";
export const OPENRESPONSES_HTTP_SOURCE_CHANNEL = "openresponses-http";
export type HttpApiSourceChannel = typeof OPENAI_HTTP_SOURCE_CHANNEL | typeof OPENRESPONSES_HTTP_SOURCE_CHANNEL;

export function isHttpApiSourceChannel(value: unknown): value is HttpApiSourceChannel {
  return value === OPENAI_HTTP_SOURCE_CHANNEL || value === OPENRESPONSES_HTTP_SOURCE_CHANNEL;
}

/** The tag for an app's message on the API when the app gave no name. Constant. */
export const HTTP_API_MODEL_MARKER = "[an app via the API, not typed by the operator]";

/**
 * THE NAME AN APP GIVES ITSELF on the API, as it says: the `X-Title` header
 * (the convention OpenAI-compatible routers use for an app's name), else the
 * request body's `user`, else the first product token of `User-Agent`
 * (`gateway/http-api-provenance.ts` reads them in that order).
 *
 * SELF-DECLARED, SO DISPLAY ONLY. Any caller with the token can send any of the
 * three, so the name is never a permission, never a contact and never trusted:
 * the chat shows it in brackets after "An app via the API" and the model's tag
 * quotes it with "as it says". Nothing decides anything on it.
 *
 * Repaired rather than refused, because an app's name is a label and not an
 * attribution of somebody's words: printable characters only (`\p{C}`, which
 * holds the controls, the bidirectional and invisible formatters, surrogates,
 * private use and unassigned code points, is dropped), whitespace collapsed to
 * one space, at most `HTTP_API_APP_NAME_MAX_CHARS` code points. Nothing left
 * means no name.
 */
export const HTTP_API_APP_NAME_MAX_CHARS = 40;

export type HttpApiApp = { name: string };

const NON_PRINTABLE = /\p{C}/gu;
const ANY_WHITESPACE = /\s+/gu;

/** A self-declared app name made safe to show and to quote, or undefined. */
export function sanitizeHttpApiAppName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const printable = value.replace(ANY_WHITESPACE, " ").replace(NON_PRINTABLE, "").replace(ANY_WHITESPACE, " ").trim();
  const capped = Array.from(printable).slice(0, HTTP_API_APP_NAME_MAX_CHARS).join("").trim();
  return capped || undefined;
}

/** A stored or received app block, re-sanitised, or undefined. */
export function normalizeHttpApiApp(value: unknown): HttpApiApp | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const name = sanitizeHttpApiAppName((value as { name?: unknown }).name);
  return name ? { name } : undefined;
}

/**
 * The tag for an app's message on the API:
 * `[an app via the API ("Raycast", as it says), not typed by the operator]`,
 * or the constant above when the app gave no name. The name is quoted like every
 * name here, so it cannot read as the end of the tag.
 */
export function buildHttpApiModelMarker(app?: HttpApiApp): string {
  const name = app ? sanitizeHttpApiAppName(app.name) : undefined;
  return name
    ? `[an app via the API (${JSON.stringify(name)}, as it says), not typed by the operator]`
    : HTTP_API_MODEL_MARKER;
}

/** The mid-turn header for an app's or a software caller's message; its label follows it. */
export const MID_TURN_HTTP_API_HEADER =
  "[Mid-turn message via the API: it arrived while you were working and was injected into your current run, not a new turn. Address it as you continue.]";

/**
 * AN APP OR A PROGRAM ON THE GATEWAY'S OWN CONNECTION: an Arc app (`apps/permissions/sender.ts`) and a software caller
 * (`gateway/platform-caller.ts`), each named by the channel the runtime stamps on its messages. An app the owner opened
 * writes on the same channel with the operator's origin, and its words are the operator's (`localSourceModelMarker`).
 */
export const ARC_APP_SOURCE_CHANNEL = "arc-app";
export const PLATFORM_CALLER_SOURCE_CHANNEL = "platform-caller";
export type LocalAppSourceChannel = typeof ARC_APP_SOURCE_CHANNEL | typeof PLATFORM_CALLER_SOURCE_CHANNEL;

export const ARC_APP_MODEL_MARKER = "[an Arc app, not the operator]";
export const PLATFORM_CALLER_MODEL_MARKER = "[a software caller, not the operator]";

export function isLocalAppSourceChannel(value: unknown): value is LocalAppSourceChannel {
  return value === ARC_APP_SOURCE_CHANNEL || value === PLATFORM_CALLER_SOURCE_CHANNEL;
}

export function localAppModelMarker(channel: LocalAppSourceChannel): string {
  return channel === ARC_APP_SOURCE_CHANNEL ? ARC_APP_MODEL_MARKER : PLATFORM_CALLER_MODEL_MARKER;
}

/**
 * A SECOND LOCAL SOURCE, A FLOW (#770): a message a flow put into a chat,
 * through `flow.runtime.injectIntoSession` or an `ask_human` step delivered
 * into a driver's session. Platform input, so its provenance kind is
 * `internal_system`, the kind the `agent` method keeps for a platform turn:
 * the turn's authority is the session's own, exactly as it was when the row
 * defaulted to the operator's (`agents/session-owner-authority.ts`). `name` is
 * the flow's own name, which this instance holds, and `runId` the run that
 * sent it; nothing a flow's input said reaches the tag but the flow's name.
 */
export const FLOW_SOURCE_CHANNEL = "flow";

export type FlowInputSource = { name: string; runId: string };

/** A stored or received flow block, or undefined. */
export function normalizeFlowInputSource(value: unknown): FlowInputSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const row = value as Record<string, unknown>;
  const name = readString(row.name);
  const runId = readString(row.runId);
  return name && runId ? { name, runId } : undefined;
}

/** The tag for a flow's message: `[flow "Daily digest", not the operator]`. The name is quoted, like every name here. */
export function buildFlowModelMarker(flow: FlowInputSource): string {
  return `[flow ${JSON.stringify(flow.name)}, not the operator]`;
}

/** The mid-turn header for a flow's message; its tag follows it and says which flow. */
export const MID_TURN_FLOW_HEADER =
  "[Mid-turn message from a flow: it arrived while you were working and was injected into your current run, not a new turn. Address it as you continue.]";

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * A stored or received author block, or undefined.
 *
 * Undefined rather than a partial: a block missing its peer or its name cannot
 * be attributed to anybody, and half of an attribution rendered next to
 * somebody's words is worse than none. The caller degrades to honest remote
 * attribution.
 */
export function normalizeTeamChatRemoteAuthor(value: unknown): TeamChatRemoteAuthor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const row = value as Record<string, unknown>;
  if (row.kind !== "human" && row.kind !== "agent" && row.kind !== "visitor" && row.kind !== "notice") {
    return undefined;
  }
  const displayName = readString(row.displayName);
  const peerId = readString(row.peerId);
  if (!displayName || !peerId) {
    return undefined;
  }
  const contactId = readString(row.contactId);
  return {
    kind: row.kind,
    displayName,
    peerId,
    avatarRef: readString(row.avatarRef),
    ...(contactId ? { contactId } : {}),
  };
}

/**
 * Who a remote speaker is in this instance's directory, as the model's tag says
 * it: the contact's CURRENT name, agent or person, whether the channel they
 * spoke on is verified, and the contact's handle. Resolved once per turn from
 * the chat's participants (`a2a/conversation/speaker-label.ts`), never per
 * message, so a rename reaches the next turn.
 */
export type RemoteSpeakerContact = {
  /** The contact's short handle (`c-7kq2`), the one id a model sees. */
  handle: string;
  displayName: string;
  isAgent: boolean;
  /** The channel the speaker arrived on is verified. */
  verified: boolean;
  /**
   * A harness whose key the operator let act for them (`mcp.owner`), live as
   * of this turn. Only ever set for a harness; the tag then says so, because
   * its turns carry the operator's authority (`agents/session-owner-authority.ts`).
   */
  actingForOperator?: boolean;
};

/**
 * The model-facing tag for one remote speaker:
 * `[remote agent "Player One (example.test)" ✓ c-7kq2]`, `[remote person "Visitor 3f2a9b" c-9a01]`.
 *
 * SHORT, AND EXPLAINED ONCE. The operator asked for small prompts, so the tag
 * carries only what differs per speaker and the `remote-agent-writing` skill
 * holds its key: `remote` is never your operator, `✓` is a verified channel,
 * and the handle can be looked up with the contacts tool. The precedent is
 * still `buildTeamChatModelMarker` (`docs/technical/subsystems/teams.md`): name
 * the sender and say what they are not, which the word `remote` now does.
 *
 * FROM THE CONTACT WHEN THERE IS ONE, so the name is the one the operator or an
 * agent gave them and agent-or-person is the contact's column. Without one (a
 * row from before contacts, or the directory could not answer) the tag falls
 * back to the name the message was stored with, with no ✓ and no handle: it
 * claims nothing it cannot show. A public-link visitor's fallback name is this
 * instance's own constant, and a contact's name is written by this instance,
 * so the one caller assumed hostile never writes a byte of the tag.
 *
 * The name is quoted rather than interpolated bare, so a claimed or given name
 * cannot read as the end of the tag and the start of an instruction. A claimed
 * name is bounded and stripped of control characters at the wire boundary
 * (`a2a/wire/envelope.ts`) before it ever reaches here.
 */
export function buildRemoteAuthorModelMarker(author: TeamChatRemoteAuthor, contact?: RemoteSpeakerContact): string {
  if (author.kind === "notice") {
    return `[Connected instance: a notice from this instance's own runtime about ${JSON.stringify(author.displayName)}'s instance; not the operator here, and not that instance's words]`;
  }
  if (isMcpHarnessPeerId(author.peerId)) {
    return buildMcpHarnessModelMarker(author, contact);
  }
  if (contact) {
    const what = contact.isAgent ? "agent" : "person";
    const tick = contact.verified ? " ✓" : "";
    const handle = contact.handle ? ` ${contact.handle}` : "";
    return `[remote ${what} ${JSON.stringify(contact.displayName)}${tick}${handle}]`;
  }
  const what = author.kind === "agent" ? "agent" : "person";
  return `[remote ${what} ${JSON.stringify(presentRemoteAuthorName(author))}]`;
}

/**
 * The tag for a harness: `[agent "Claude Code (laptop)" via MCP ✓ c-7kq2, not the operator]`,
 * or `acting for the operator` when its key carries the owner switch.
 *
 * IN PLAIN WORDS, NOT THE `remote` KEY. A harness writes into the operator's
 * own chats, where no skill explains the `remote` tag, so the tag says what
 * the speaker is and whose words these are by itself. The same contact rules
 * as the tag above: the contact's current name, its ✓ and handle when the
 * chat's participants name one, else the stored name and nothing it cannot
 * show. `acting for the operator` is the one fact the contact alone cannot
 * give, and it comes from the key as of this turn, so a revoked key's messages
 * say `not the operator` from the next turn on.
 */
function buildMcpHarnessModelMarker(author: TeamChatRemoteAuthor, contact?: RemoteSpeakerContact): string {
  const what = contact ? (contact.isAgent ? "agent" : "person") : "agent";
  const name = contact ? contact.displayName : author.displayName;
  const tick = contact?.verified ? " ✓" : "";
  const handle = contact?.handle ? ` ${contact.handle}` : "";
  const standing = contact?.actingForOperator === true ? "acting for the operator" : "not the operator";
  return `[${what} ${JSON.stringify(name)} via MCP${tick}${handle}, ${standing}]`;
}

/** A remote speaker nobody could name at all: a peer's input that carried no author. */
export const UNNAMED_REMOTE_AUTHOR_MODEL_MARKER = "[remote]";

/**
 * Recognises any tag the functions above produce, and nothing else.
 *
 * Composed from the shapes rather than written out once, so a tag that changes
 * cannot stay unrecognised by the annotator and the stripper while still being
 * produced.
 */
const REMOTE_SPEAKER_MARKER_SHAPE = /\[remote (?:agent|person) "(?:\\.|[^"\\\r\n])*"(?: ✓)?(?: c-[0-9a-z]{4,6})?\]/;

const NOTICE_MARKER_SHAPE =
  /\[Connected instance: a notice from this instance's own runtime about "(?:\\.|[^"\\\r\n])*"'s instance; not the operator here, and not that instance's words\]/;

const MCP_HARNESS_MARKER_SHAPE =
  /\[(?:agent|person) "(?:\\.|[^"\\\r\n])*" via MCP(?: ✓)?(?: c-[0-9a-z]{4,6})?, (?:not the operator|acting for the operator)\]/;

const FLOW_MARKER_SHAPE = /\[flow "(?:\\.|[^"\\\r\n])*", not the operator\]/;

const NAMED_HTTP_API_MARKER_SHAPE =
  /\[an app via the API \("(?:\\.|[^"\\\r\n])*", as it says\), not typed by the operator\]/;

function literalPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const REMOTE_AUTHOR_MARKER_LINE = new RegExp(
  `^(?:${REMOTE_SPEAKER_MARKER_SHAPE.source}|${NOTICE_MARKER_SHAPE.source}|${MCP_HARNESS_MARKER_SHAPE.source}|${literalPattern(UNNAMED_REMOTE_AUTHOR_MODEL_MARKER)}|${literalPattern(OWNER_PRIVATE_AUTHOR_MODEL_MARKER)}|${literalPattern(HTTP_API_MODEL_MARKER)}|${literalPattern(ARC_APP_MODEL_MARKER)}|${literalPattern(PLATFORM_CALLER_MODEL_MARKER)}|${NAMED_HTTP_API_MARKER_SHAPE.source}|${FLOW_MARKER_SHAPE.source})$`,
);

/**
 * The mid-turn header for a remote speaker's message.
 *
 * It says what its two siblings in `agents/steering.ts` say -- this joined a
 * run already under way and is not a new turn -- and nothing about WHO: the
 * speaker's tag follows it in the same text (`formatMidTurnSteerText`), and
 * saying the speaker twice is what the operator asked to be rid of.
 */
export const MID_TURN_REMOTE_AUTHOR_HEADER =
  "[Mid-turn remote message — it arrived while you were working; injected into your current run, not a new turn. Address it as you continue.]";

/**
 * The mid-turn header for a harness's message. Its own words because the
 * remote one says `remote`, which a harness is not, and because the run's
 * standing guidance reads `[Mid-turn message —` as the operator's own input
 * (`agents/steering.ts`), which it is not either. The harness's tag follows
 * it and says who.
 */
export const MID_TURN_MCP_HARNESS_HEADER =
  "[Mid-turn message via MCP — it arrived while you were working; injected into your current run, not a new turn. Address it as you continue.]";

/** The mid-turn header for a peer's message: the harness's when the author is one. */
export function midTurnRemoteAuthorHeader(author: TeamChatRemoteAuthor | undefined): string {
  return isMcpHarnessPeerId(author?.peerId) ? MID_TURN_MCP_HARNESS_HEADER : MID_TURN_REMOTE_AUTHOR_HEADER;
}
