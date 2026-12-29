// Team chat: a message another agent sent into this session (sessions_send /
// A2A reply steps). Stored role is "user" so the model treats it as input,
// but it is NOT operator content. Renders exactly like a normal assistant
// reply -- the sending agent's avatar, name, and layout -- with a tinted body
// so it reads as a teammate speaking rather than this session's own agent.
// Avatars and names open the AGENT's page; the name of the other end's CHAT, in
// the header beside its agent, opens that chat (the viewed chat is not named).
// When that chat has no name to draw, a "from conversation" / "to conversation"
// footer link (in the model-name slot, before the copy button) is the way in.
// Routed here by UserMessage via
// `metadata.custom.interSession` (runtime `provenance.kind === "inter_session"`).
import { Fragment, memo, useContext, useMemo, useRef, type ReactNode } from "react";
import { ArrowRight, BadgeCheck } from "lucide-react";
import { MessagePrimitive } from "@assistant-ui/react";
import { useNavigate } from "react-router-dom";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { ForeignAgentLabel } from "@/components/sharing/ForeignAgentLabel";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { harnessPeerSenderName } from "@/lib/acp-harness";
import {
  remoteAuthorPresentation,
  type RemoteAuthorPresentation,
  type UiTeamChatRemoteAuthor,
} from "@/lib/remoteAuthorPresentation";
import { contactPagePath, isMcpHarnessPeerId, lookupSpeakerContact } from "@/lib/remoteContacts";
import {
  A2A_PEER_SEND_ROUTE_LABEL,
  REMOTE_AUTHOR_FALLBACK_NAME,
  REMOTE_OPERATOR_NAME,
  isA2aPeerSendRecord,
  peerName,
} from "@/lib/a2a-connections";
import { useChatSpeakerContacts } from "@/components/chat/chat-speakers-context";
import { useHostedChat } from "@/components/chat/hosted-chat-context";
import { SessionShortLine, sessionLine } from "@/components/chat/SessionPlace";
import { useSiteName } from "@/contexts/SiteSettingsContext";
import { useKnownSession } from "@/hooks/useKnownSession";
import { cn } from "@/lib/utils";
import { CompactLayoutContext, OutboardAvatarsContext } from "@/components/assistant-ui/thread/contexts";
import {
  MessageCopyButton,
  MessageOverflowMenu,
  MessageTime,
} from "@/components/assistant-ui/thread/message-parts";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import { ShowMoreClamp } from "@/components/chat/ShowMoreClamp";
import { trustedContactWords } from "@/lib/trusted-contact-message";
import type { UiTeamChatRecord } from "@/lib/message-converter";

/**
 * The teammate's tint, opaque (ruling 4: no alpha under text): the muted tone at
 * 60% over the page, the colour `bg-muted/60` drew. The folded "Show more"
 * stands on the same fill.
 */
const TEAM_CHAT_FILL = "bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--background)))]";

export interface TeamChatStatusNote {
  label: string;
  tone: "ok" | "failed" | "warn";
}

export interface TeamChatMessageCardProps {
  sourceSessionKey?: string;
  text: string;
  createdAt?: Date;
  /** Small coloured note in the footer (before any "from conversation" link), e.g. a
   *  subagent task outcome: "Task completed — Team chat test". */
  statusNote?: TeamChatStatusNote;
  /** First-class thread metadata. Legacy callers may still pass only
   *  sourceSessionKey while old provenance records remain in history. */
  teamChat?: UiTeamChatRecord;
  /**
   * This row arrived from a paired instance (`provenance.kind ===
   * "remote_peer"`), whatever the author block turns out to say.
   *
   * Passed separately from the record because the two do not always travel
   * together: a peer's conversational input is persisted with its provenance
   * before anything builds a thread record for it, and a user-role row with no
   * record would otherwise take the operator's own bubble. "You" is only ever
   * the viewing operator, so the flag alone is enough to keep it out of there.
   */
  remotePeer?: boolean;
  /**
   * Who spoke, when it is carried outside the record.
   *
   * `provenance.remoteAuthor` is the same block the record carries, lifted by
   * the converter; whichever arrives is used, and the record wins when both do.
   */
  remoteAuthor?: UiTeamChatRemoteAuthor;
  /**
   * No session sent this row: the runtime wrote it (a job's resume prompt, the
   * resume after a reload). Its sender is then the installation by its name,
   * where a row that names nobody reads "Agent".
   */
  fromRuntime?: boolean;
  /**
   * Another session of this chat's harness sent it through the harness's own messaging, and its process is no chat
   * of this installation's: it names itself, so it is headed as an unverified peer of the harness, never as the site,
   * and its words are drawn as words from elsewhere (security review of lane J, M1).
   */
  harnessPeer?: boolean;
  /** Rendered inside another message (for example, a historical waited reply
   *  under a sessions_send tool pill). Uses a plain div
   *  instead of a second MessagePrimitive.Root, and drops the overflow menu
   *  (it would act on the ENCLOSING message, not this reply). */
  embedded?: boolean;
}

/** Render historical `sessions_send` replies which lived only inside the tool
 *  result. Current acceptance-only results have no reply; typed callback turns
 *  are the single operator-facing card. */
export function extractTeammateReplyFromToolResult(
  toolName: string | undefined,
  result: unknown,
): { reply: string; sessionKey?: string } | null {
  if (!toolName || !/(^|_)sessions_send$/.test(toolName)) return null;
  if (typeof result !== "string" || !result.trim()) return null;
  try {
    const data = JSON.parse(result) as {
      status?: string;
      reply?: string;
      sessionKey?: string;
      teamChatReplyPersisted?: boolean;
    };
    // This marker existed during the historical waited-result transition.
    // Keep it so those transcripts do not render the same reply twice.
    if (data?.teamChatReplyPersisted === true) return null;
    if (typeof data?.reply === "string" && data.reply.trim()) {
      return {
        reply: data.reply,
        sessionKey: typeof data.sessionKey === "string" ? data.sessionKey : undefined,
      };
    }
  } catch {
    // not JSON -- an error text or foreign tool shape; nothing to surface
  }
  return null;
}

const STATUS_TONE_CLS: Record<TeamChatStatusNote["tone"], string> = {
  ok: "text-[hsl(var(--tone-success-fg))]",
  failed: "text-destructive",
  warn: "text-[hsl(var(--tone-warning-fg))]",
};

const TEAM_CHAT_MESSAGE_PREFIX_RE = /^\s*\[Team Chat Message\]\s*:\s*/i;

/** Remove the model-facing delivery marker from operator-facing card text. */
function cleanTeamChatDisplayText(text: string): string {
  return text.replace(TEAM_CHAT_MESSAGE_PREFIX_RE, "");
}

/** Parse `agent:<agentId>:<channel>:...` into the sender's agent id and the
 *  chat route for that session (chat URLs are the session key with ":"
 *  swapped for "/", e.g. /chat/agent/mika/subagent/<uuid>). */
function parseSourceSession(key?: string): { agentId: string | null; path: string | null } {
  if (!key) return { agentId: null, path: null };
  const parts = key.split(":").filter(Boolean);
  if (parts[0] !== "agent" || parts.length < 2 || !parts[1]) {
    return { agentId: null, path: null };
  }
  return {
    agentId: parts[1],
    path: parts.length >= 3 ? `/chat/${parts.map(encodeURIComponent).join("/")}` : null,
  };
}

export const TeamChatMessageCard = memo(function TeamChatMessageCard({
  sourceSessionKey: legacySourceSessionKey,
  text,
  createdAt,
  statusNote,
  teamChat,
  remotePeer,
  remoteAuthor,
  fromRuntime,
  harnessPeer,
  embedded,
}: TeamChatMessageCardProps) {
  const navigate = useNavigate();
  const siteName = useSiteName();
  const squeezed = useContext(CompactLayoutContext);
  // Room for the avatar outside the reading column (see OutboardAvatarsContext).
  const outboard = useContext(OutboardAvatarsContext);
  const agents = useAgentList();
  // Marker-parsed records (CLI transcripts, see parseTeamChatModelText in
  // message-converter) name only the OTHER end -- the blank side is this
  // chat's own agent. `||` (not `??`) so empty-string ids fall through.
  const { agentName: currentAgentId, sessionKey: viewedSessionKey } = useChatComposer();
  const isOutgoing = teamChat?.direction === "outgoing";
  const sourceSessionKey = teamChat?.fromSessionKey || legacySourceSessionKey;
  const destinationSessionKey = teamChat?.toSessionKey;
  const parsedSourceSession = parseSourceSession(sourceSessionKey);
  const parsedDestinationSession = parseSourceSession(destinationSessionKey);
  const sourceAgentId =
    teamChat?.fromAgentId || parsedSourceSession.agentId || (isOutgoing ? currentAgentId || null : null);
  const destinationAgentId =
    teamChat?.toAgentId || parsedDestinationSession.agentId || (isOutgoing ? null : currentAgentId || null);
  const agentsById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  const hosted = useHostedChat();
  // THE CONTACT A SPEAKER WHO IS NOT THE OPERATOR IS FILED UNDER, in any chat
  // that has read its participants (a shared chat, or the operator's own chat a
  // coding harness wrote in): their current name, the verified mark and the
  // contact to open. A row the chat has no contact for keeps the name it was
  // stored with.
  const speakerContacts = useChatSpeakerContacts();
  const speakerContactFor = (author: UiTeamChatRemoteAuthor | undefined) =>
    author ? lookupSpeakerContact(speakerContacts, author) : undefined;
  // Who actually spoke, when the speaker is on another instance. The decision
  // is made in `lib/remoteAuthorPresentation`, so this component never reads an
  // A2A shape -- it renders the same name-avatar-tint layout it always has.
  const resolvedRemoteAuthor = teamChat?.remoteAuthor ?? remoteAuthor;
  const remotePresentation = resolvedRemoteAuthor
    ? remoteAuthorPresentation(resolvedRemoteAuthor, speakerContactFor(resolvedRemoteAuthor))
    : null;
  // Words another instance wrote (a share member, a paired peer, a visitor, a
  // harness) parse no raw HTML and fetch no picture from elsewhere (sharing
  // security review item 6): the label tells the reader who spoke, and the
  // trusted renderer would load a stranger's image or page as the chat draws.
  // A trusted contact's words, passed on from the chat they wrote in: theirs, under the name on their card.
  const trustedContact = isOutgoing ? undefined : teamChat?.fromContact;
  const wordsFromElsewhere =
    Boolean(remotePresentation) || Boolean(remotePeer) || Boolean(harnessPeer) || Boolean(trustedContact);
  const rosterSender = agentsById.get(sourceAgentId ?? "");
  // A person on the other instance is theirs, not an agent's: their own name and
  // face. An agent is the imported one, so this instance's roster row -- the
  // operator named it and can open its page -- with the remote author's name as
  // the fallback when the import has since been removed.
  const senderAgent = trustedContact
    ? { id: trustedContact.id, name: trustedContact.name }
    : remotePresentation && !remotePresentation.preferLocalAgentIdentity
      ? remotePresentation.avatarSubject
      : (rosterSender ?? remotePresentation?.avatarSubject ?? { id: sourceAgentId ?? "agent" });
  // With an author block, the block says whether an agent or a person spoke.
  // Without one, the roster's execution kind answers, which is what gives a
  // message with unreadable authorship the honest remote-agent attribution
  // rather than a silently local-looking one.
  const senderIsRemoteAgent = remotePresentation
    ? remotePresentation.remoteAgent
    : Boolean(remotePeer) || isRemoteAgent(rosterSender);
  // A remote person has no page on this instance, so their name and face are not
  // links. Every other sender keeps the navigation it had.
  const senderAgentPageId =
    trustedContact || (remotePresentation && !remotePresentation.preferLocalAgentIdentity) ? null : sourceAgentId;
  // A peer's row with no readable author at all. Still remote, still not the
  // chat's own agent and never the reader: an honest name rather than a guess.
  // In a chat another instance STARTED that somebody is their person, who is
  // "Remote Operator" until a name is known. Everywhere else it stays the shared
  // agent it always was.
  const unauthoredRemoteName =
    remotePeer && !remotePresentation ? (hosted ? REMOTE_OPERATOR_NAME : REMOTE_AUTHOR_FALLBACK_NAME) : undefined;
  // What THIS instance calls the connection the row came over, beside the name
  // its author claims: two people on two instances may claim the same one. Only
  // in a chat another instance started, and only for a peer this instance has
  // in its list.
  const connectionLabelMarkFor = (peerId: string | undefined) => {
    const label = hosted && peerId ? hosted.connectionLabels.get(peerId) : undefined;
    return label ? (
      <span className="min-w-0 truncate font-normal text-muted-foreground" data-connection-label="true">
        {label}
      </span>
    ) : null;
  };
  const connectionLabelMark = connectionLabelMarkFor(resolvedRemoteAuthor?.peerId);
  // "Shared with you" says an agent was shared WITH this instance. In a chat
  // another instance started, this instance did the sharing, so the other
  // side's agent was never shared with it and the badge would say the opposite
  // of the truth. A coding harness was never shared either: its presentation
  // is not a remote agent (`remoteAuthorPresentation`). Everywhere else it stays.
  const showRemoteAgentBadge = senderIsRemoteAgent && !hosted;
  // A share member's words wear the Foreign agent label (finding 5), from the
  // peer id the runtime stored; a name never decides it.
  const foreignAgentMark = remotePresentation?.foreignShareAgent ? <ForeignAgentLabel className="ml-1.5" /> : null;
  // THE AGENT'S SEND TO THE OTHER SIDE OF A SHARED CHAT. The record names this
  // chat's agent at both ends (`isA2aPeerSendRecord`), so drawn as any other
  // outgoing card it would read "Wanda to Wanda" over a link back into this very
  // chat. Who it went to is the chat's own connection, by what THIS instance
  // calls it: a name with no face and no page here, and no conversation to open.
  const peerSend = isA2aPeerSendRecord(teamChat);
  // A share send (the share tool's words to members): see the recipient below.
  const shareSend = isOutgoing && !peerSend && (teamChat?.threadId ?? "").startsWith("share:");
  const peerSendRecipientName = peerSend
    ? (hosted?.otherSideName ?? peerName(undefined))
    : shareSend
      ? "the share's members"
      : undefined;
  // WHICH SESSIONS THESE ARE, when both ends are the same agent (operator,
  // 2026-11-11: a card headed "Mai → Mai"): each end's role and short line,
  // from what the team reads have said about its key. Only on a local
  // teammate's card: a speaker on another instance is not a session here.
  const betweenLocalSessions = !wordsFromElsewhere && !peerSend && !shareSend;
  const sourceSession = useKnownSession(betweenLocalSessions ? sourceSessionKey : undefined);
  const destinationSession = useKnownSession(betweenLocalSessions && isOutgoing ? destinationSessionKey : undefined);
  // THE CHAT THE READER IS IN is not named on its own card (operator,
  // 2026-11-11: "we know the chat we're in already"): that end keeps its agent,
  // its face and its role, and the other end's chat name says where the message
  // went or came from. Decided by the session key, so two chats that share a
  // title are still told apart. A card drawn with no chat open (no key) names
  // both ends.
  const isViewedChat = (key: string | undefined) => Boolean(viewedSessionKey) && key === viewedSessionKey;
  const sourceIsViewed = isViewedChat(sourceSessionKey);
  const destinationIsViewed = isViewedChat(destinationSessionKey);
  // WHO IT WENT TO, when the row says: the other side's latest speaker as the
  // runtime recorded them when this send was written (`remoteRecipient`), drawn
  // with the name and face their own card is drawn with and the same muted
  // connection mark. A row written before they had spoken, or before the
  // record carried it, keeps the connection's name above.
  // A share send (the share tool's words to members, `share:<shareId>` thread) is
  // also written from this chat's agent to itself, so drawn as a local send it
  // read "Mai to Mai" (operator, 2026-10-27). Who it went to is the member the
  // runtime recorded (`remoteRecipient`) under the foreign-agent label, or the
  // share's members when several took the words.
  const peerSendRecipient =
    (peerSend || shareSend) && teamChat?.remoteRecipient
      ? remoteAuthorPresentation(teamChat.remoteRecipient, speakerContactFor(teamChat.remoteRecipient))
      : null;
  // A filed speaker's name opens their contact, where they are renamed, tagged
  // and verified, with the tick beside it when a channel of theirs is verified.
  // The handle is in the tooltip: the one id of theirs a person is shown.
  const renderRemoteName = (presentation: RemoteAuthorPresentation | null, name: string, className: string) => {
    const contact = presentation?.contact;
    if (!contact) {
      // A harness session shows its harness and a short tag; the full key is in the tooltip.
      const sessionKey = presentation?.harnessSessionKey;
      return (
        <span className={className} title={sessionKey ? `Session ${sessionKey}` : undefined} data-harness-session={sessionKey}>
          {name}
        </span>
      );
    }
    const label = contact.handle ? `Open ${name}'s contact (${contact.handle})` : `Open ${name}'s contact`;
    return (
      <>
        <button
          type="button"
          onClick={() => navigate(contactPagePath(contact))}
          className={`${className} cursor-pointer hover:underline`}
          title={label}
          aria-label={label}
          data-remote-contact={contact.id}
        >
          {name}
        </button>
        {contact.verified ? (
          <BadgeCheck
            className="h-3.5 w-3.5 shrink-0 text-emerald-600"
            role="img"
            aria-label="Verified"
            data-remote-verified="true"
          />
        ) : null}
      </>
    );
  };
  const destinationAgent = agentsById.get(destinationAgentId ?? "") ?? {
    id: destinationAgentId ?? "agent",
  };
  const senderDisplayName =
    (senderAgent as { name?: string }).name ??
    remotePresentation?.displayName ??
    unauthoredRemoteName ??
    sourceAgentId ??
    (harnessPeer ? harnessPeerSenderName(viewedSessionKey) : fromRuntime ? siteName : "Agent");
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  const destinationDisplayName =
    (destinationAgent as { name?: string }).name ??
    destinationAgentId ??
    "Agent";
  const destinationAvatarUrl = getAgentAvatarUrl(destinationAgent);
  const identitySessionKey = peerSend || shareSend ? undefined : isOutgoing ? destinationSessionKey : sourceSessionKey;
  const path = peerSend || shareSend ? null : isOutgoing ? parsedDestinationSession.path : parsedSourceSession.path;
  const displayText = trustedContact ? trustedContactWords(text) : cleanTeamChatDisplayText(text);
  const threadStatus = statusNote;
  const routeLabel = peerSend ? A2A_PEER_SEND_ROUTE_LABEL : isOutgoing ? "to conversation" : "from conversation";
  // WHERE THE OTHER END'S CHAT IS OPENED FROM (operator, 2026-11-11: "make the
  // chat name a link to the conversation and remove 'to conversation'"). The
  // header names each end's chat when it can (`SessionShortLine`) and that name
  // is the link: the other end's (the destination of a send, the sender of a
  // message), and also the sender's own on a send between two chats the reader
  // is in neither of. The chat the reader is in is never linked. An end with no
  // name to draw (a session no team read has described, a chat with no title,
  // description or arc label), or a card whose header draws no names (a notice),
  // has nothing in the header to link, so the footer link stays as the way in.
  const headerDrawsOtherEnd = teamChat?.direction !== "notice" && (isOutgoing || Boolean(senderAgentPageId));
  const otherEndSession = isOutgoing ? destinationSession : sourceSession;
  const otherEndIsViewed = isOutgoing ? destinationIsViewed : sourceIsViewed;
  const headerNamesOtherEnd = headerDrawsOtherEnd && Boolean(sessionLine(otherEndSession));
  const footerChatLink = Boolean(path) && !otherEndIsViewed && !headerNamesOtherEnd;
  // The footer's parts, dot-separated. "from conversation" and "to conversation"
  // show only as a link, and only when the header carries none: with no session
  // to open they say nothing (operator, 2026-10-13: "dont show 'from
  // conversation' if there's no link to show"). A peer send's label says where
  // the words went, so it stays as text, and a coding harness's message says
  // how it arrived: "via MCP" (operator, 2026-10-13: "shouldnt we say 'via MCP'").
  const viaMcp = isMcpHarnessPeerId(resolvedRemoteAuthor?.peerId);
  // The tinted card: a press anywhere on it opens or folds a long message.
  const bodyRef = useRef<HTMLDivElement>(null);
  const footerParts: ReactNode[] = [];
  if (createdAt) footerParts.push(<MessageTime date={createdAt} />);
  if (threadStatus) {
    footerParts.push(<span className={`font-medium ${STATUS_TONE_CLS[threadStatus.tone]}`}>{threadStatus.label}</span>);
  }
  if (viaMcp) {
    footerParts.push(<span data-team-chat-via="mcp">via MCP</span>);
  } else if (path && footerChatLink) {
    footerParts.push(
      <button onClick={() => navigate(path)} className="underline hover:text-foreground" title={identitySessionKey}>
        {routeLabel}
      </button>,
    );
  } else if (peerSend) {
    footerParts.push(<span title={identitySessionKey}>{routeLabel}</span>);
  }
  const destinationAvatar = (
    <img
      src={destinationAvatarUrl}
      alt={`${destinationDisplayName} avatar`}
      onError={handleAvatarError(destinationAgent)}
      className="h-8 w-8 shrink-0 rounded-full object-cover ring-2 ring-card group-hover/tcdest:ring-primary/40 shadow-sm transition"
      draggable={false}
    />
  );
  const renderSenderAvatar = (className: string) => {
    const image = (
      <img
        src={senderAvatarUrl}
        alt={senderDisplayName}
        onError={handleAvatarError(senderAgent ?? { name: senderDisplayName })}
        className="h-8 w-8 rounded-full object-cover ring-2 ring-card group-hover:ring-primary/40 shadow-sm transition"
        draggable={false}
      />
    );
    if (!senderAgentPageId) {
      return <span className={`shrink-0 rounded-full ${className}`}>{image}</span>;
    }
    return (
      <button
        type="button"
        onClick={() => navigate(`/agents/${senderAgentPageId}`)}
        className={`group shrink-0 rounded-full cursor-pointer ${className}`}
        title={`Open ${senderDisplayName}'s page`}
        aria-label={`Open ${senderDisplayName}'s page`}
      >
        {image}
      </button>
    );
  };

  const inner = (
    <>
      {/* mb-1.5: a little air between the name and the reply under it (operator, 2026-09-06: "the spacing is good for team chat"). */}
      {/* An outgoing card's two ends are a group each, so a header too long for
          one row breaks between them and never inside one. */}
      <div
        className={cn(
          "flex min-w-0 items-center gap-1.5 pt-3 mb-1.5 text-xs font-semibold leading-tight tracking-tight text-foreground",
          isOutgoing && "flex-wrap gap-y-1",
        )}
      >
        {!squeezed && renderSenderAvatar(outboard ? "md:hidden" : "")}
        {teamChat?.direction === "notice" ? (
          "Team chat"
        ) : isOutgoing ? (
          <>
            {/* The width leaves room for the avatar that leads the row on a phone. */}
            <span className="flex min-w-0 max-w-[calc(100%-2.75rem)] items-center gap-1.5">
            {sourceAgentId ? (
              <button
                type="button"
                onClick={() => navigate(`/agents/${sourceAgentId}`)}
                className="truncate cursor-pointer hover:underline"
                title={`Open ${senderDisplayName}'s page`}
              >
                {senderDisplayName}
              </button>
            ) : (
              <span className="truncate">{senderDisplayName}</span>
            )}
            <SessionShortLine session={sourceSession} here={sourceIsViewed} to={parsedSourceSession.path} />
            </span>
            <span className="sr-only">to</span>
            <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {/* Avatar and name open the AGENT's page like every other avatar;
                the chat's own name, after them, opens the session. */}
            {peerSendRecipient ? (
              // A face and a name with no page here, so neither is a link.
              <span className="flex min-w-0 items-center gap-1.5" data-a2a-peer-send-to="true">
                <img
                  src={getAgentAvatarUrl(peerSendRecipient.avatarSubject)}
                  alt={`${peerSendRecipient.displayName} avatar`}
                  onError={handleAvatarError(peerSendRecipient.avatarSubject)}
                  className="h-8 w-8 shrink-0 rounded-full object-cover ring-2 ring-card shadow-sm"
                  draggable={false}
                />
                {renderRemoteName(peerSendRecipient, peerSendRecipient.displayName, "ml-1.5 min-w-0 truncate")}
                {connectionLabelMarkFor(teamChat?.remoteRecipient?.peerId)}
                {peerSendRecipient.foreignShareAgent ? <ForeignAgentLabel className="ml-1.5" /> : null}
              </span>
            ) : peerSendRecipientName ? (
              <span className="min-w-0 truncate" data-a2a-peer-send-to="true">
                {peerSendRecipientName}
              </span>
            ) : destinationAgentId ? (
              <button
                type="button"
                onClick={() => navigate(`/agents/${destinationAgentId}`)}
                aria-label={`Open ${destinationDisplayName}'s page`}
                title={`Open ${destinationDisplayName}'s page`}
                // Named group so the ring reacts to THIS button only -- the
                // card's own MessagePrimitive.Root also carries `group`, so a
                // bare group-hover would tint on any bubble hover.
                className="group/tcdest relative shrink-0 rounded-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
              >
                <span aria-hidden="true" className="absolute -inset-1.5 rounded-full" />
                {destinationAvatar}
              </button>
            ) : (
              destinationAvatar
            )}
            {/* ml-1.5 tops up the row's gap-1.5 so avatar→name reads as the
                same 12px rhythm as the main avatar→name pairing. */}
            {peerSendRecipientName ? null : destinationAgentId ? (
              <button
                type="button"
                onClick={() => navigate(`/agents/${destinationAgentId}`)}
                className="ml-1.5 truncate cursor-pointer hover:underline"
                title={`Open ${destinationDisplayName}'s page`}
              >
                {destinationDisplayName}
              </button>
            ) : (
              <span className="ml-1.5 truncate">{destinationDisplayName}</span>
            )}
            <SessionShortLine session={destinationSession} here={destinationIsViewed} to={parsedDestinationSession.path} />
            </span>
          </>
        ) : senderAgentPageId ? (
          <>
            <button
              type="button"
              onClick={() => navigate(`/agents/${senderAgentPageId}`)}
              className="truncate cursor-pointer hover:underline"
              title={`Open ${senderDisplayName}'s page`}
            >
              {senderDisplayName}
            </button>
            {connectionLabelMark}
            {showRemoteAgentBadge ? <RemoteAgentBadge /> : null}
            {foreignAgentMark}
            <SessionShortLine session={sourceSession} here={sourceIsViewed} to={parsedSourceSession.path} />
          </>
        ) : (
          <>
            {renderRemoteName(remotePresentation, senderDisplayName, "truncate")}
            {connectionLabelMark}
            {showRemoteAgentBadge ? <RemoteAgentBadge /> : null}
            {foreignAgentMark}
          </>
        )}
      </div>
      <div className="text-foreground pb-3 text-[15px] [&_.prose]:text-[15px]">
        {/* The tint is the only visual difference from a normal assistant
            reply -- it marks the words as a teammate's, not this agent's. */}
        <div ref={bodyRef} className={`group/message-copy relative mt-1 rounded-lg ${TEAM_CHAT_FILL} px-3.5 py-2.5`} data-team-chat-body="true">
          {/* On a solid fill of its own with a light shadow, so the icon never
              sits on the words under it (operator, 2026-10-13: "have a
              background when hovered, so it doesnt merge with text"). */}
          <MessageCopyButton
            text={displayText}
            className="absolute right-2 top-[10px] z-10 bg-card shadow-surface hover:bg-muted"
          />
          {/* A long message shows three lines with "Show more" at the end of
              the third; the copy button above still copies all of it. */}
          <ShowMoreClamp storeKey={`team-chat:${createdAt?.getTime() ?? ""}:${displayText}`} fillClassName={TEAM_CHAT_FILL} surfaceRef={bodyRef}>
            <SmartText text={displayText} allowHtml={!wordsFromElsewhere} untrustedMedia={wordsFromElsewhere} />
          </ShowMoreClamp>
        </div>
      </div>
      <div className="flex h-[30px] items-center gap-2 -mt-2 mb-1">
        <span className="text-xs text-muted-foreground">
          {footerParts.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && " · "}
              {part}
            </Fragment>
          ))}
        </span>
        {!embedded && <MessageOverflowMenu />}
      </div>
    </>
  );

  return (
    <div className="flex items-start gap-3">
      {!squeezed && outboard && renderSenderAvatar("hidden md:block mt-3 -ml-11")}
      {embedded ? (
        <div className="group flex-1 min-w-0">{inner}</div>
      ) : (
        <MessagePrimitive.Root className="group flex-1 min-w-0">{inner}</MessagePrimitive.Root>
      )}
    </div>
  );
});
