// Team chat: a message another agent sent into this session (sessions_send /
// A2A reply steps). Stored role is "user" so the model treats it as input,
// but it is NOT operator content. Renders exactly like a normal assistant
// reply -- the sending agent's avatar, name, and layout -- with a tinted body
// so it reads as a teammate speaking rather than this session's own agent,
// and a "via session" footer link (in the model-name slot, before the copy
// button) to the sender's session. Routed here by UserMessage via
// `metadata.custom.interSession` (gateway `provenance.kind === "inter_session"`).
import { memo, useContext, useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { MessagePrimitive } from "@assistant-ui/react";
import { useNavigate } from "react-router-dom";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import {
  MessageCopyButton,
  MessageOverflowMenu,
  MessageTime,
} from "@/components/assistant-ui/thread/message-parts";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import type { UiTeamChatRecord } from "@/lib/message-converter";

export interface TeamChatStatusNote {
  label: string;
  tone: "ok" | "failed" | "warn";
}

export interface TeamChatMessageCardProps {
  sourceSessionKey?: string;
  text: string;
  createdAt?: Date;
  /** Small coloured note in the footer (before "via session"), e.g. a
   *  subagent task outcome: "Task completed — Team chat test". */
  statusNote?: TeamChatStatusNote;
  /** First-class thread metadata. Legacy callers may still pass only
   *  sourceSessionKey while old provenance records remain in history. */
  teamChat?: UiTeamChatRecord;
  /** Rendered inside another message (e.g. a teammate's waited reply under a
   *  sessions_send tool pill in an assistant message). Uses a plain div
   *  instead of a second MessagePrimitive.Root, and drops the overflow menu
   *  (it would act on the ENCLOSING message, not this reply). */
  embedded?: boolean;
}

/** Render historical `sessions_send` replies which lived only inside the tool
 *  result. Current results carry `teamChatReplyPersisted`, because their typed
 *  adjacent transcript record is the single operator-facing card. */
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
    // New sessions_send results persist an adjacent typed team-chat record.
    // Keep this extractor only for historical results which lack that record.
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
  ok: "text-[hsl(var(--status-done))]",
  failed: "text-destructive",
  warn: "text-[hsl(var(--status-warn))]",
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
  embedded,
}: TeamChatMessageCardProps) {
  const navigate = useNavigate();
  const squeezed = useContext(CompactLayoutContext);
  const agents = useAgentList();
  const isOutgoing = teamChat?.direction === "outgoing";
  const sourceSessionKey = teamChat?.fromSessionKey ?? legacySourceSessionKey;
  const destinationSessionKey = teamChat?.toSessionKey;
  const parsedSourceSession = parseSourceSession(sourceSessionKey);
  const parsedDestinationSession = parseSourceSession(destinationSessionKey);
  const sourceAgentId = teamChat?.fromAgentId ?? parsedSourceSession.agentId;
  const destinationAgentId = teamChat?.toAgentId ?? parsedDestinationSession.agentId;
  const agentsById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  const senderAgent = agentsById.get(sourceAgentId ?? "") ?? { id: sourceAgentId ?? "agent" };
  const destinationAgent = agentsById.get(destinationAgentId ?? "") ?? {
    id: destinationAgentId ?? "agent",
  };
  const senderDisplayName =
    (senderAgent as { name?: string; identity?: { name?: string } }).identity?.name ??
    (senderAgent as { name?: string }).name ??
    sourceAgentId ??
    "Agent";
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  const destinationDisplayName =
    (destinationAgent as { name?: string; identity?: { name?: string } }).identity?.name ??
    (destinationAgent as { name?: string }).name ??
    destinationAgentId ??
    "Agent";
  const destinationAvatarUrl = getAgentAvatarUrl(destinationAgent);
  const identitySessionKey = isOutgoing ? destinationSessionKey : sourceSessionKey;
  const path = isOutgoing ? parsedDestinationSession.path : parsedSourceSession.path;
  const displayText = cleanTeamChatDisplayText(text);
  const threadStatus: TeamChatStatusNote | undefined = teamChat?.paused
    ? { label: "Thread paused", tone: "warn" }
    : teamChat?.notice === "thread_resumed"
      ? { label: "Thread resumed", tone: "ok" }
      : teamChat?.notice === "thread_closed"
        ? { label: "Thread closed", tone: "warn" }
        : statusNote;
  const routeLabel = isOutgoing ? "to session" : "via session";
  const destinationAvatar = (
    <img
      src={destinationAvatarUrl}
      alt={`${destinationDisplayName} avatar`}
      onError={handleAvatarError(destinationAgent)}
      className="h-8 w-8 shrink-0 rounded-full object-cover ring-2 ring-card shadow-sm"
      draggable={false}
    />
  );

  const inner = (
    <>
      <div className="flex min-w-0 items-center gap-1.5 pt-3 text-xs font-semibold leading-tight tracking-tight text-foreground">
        {teamChat?.direction === "notice" ? (
          "Team chat"
        ) : isOutgoing ? (
          <>
            <span className="truncate">{senderDisplayName}</span>
            <span className="sr-only">to</span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {path ? (
              <button
                type="button"
                onClick={() => navigate(path)}
                aria-label={`Open ${destinationDisplayName}'s session`}
                title={`Open ${destinationDisplayName}'s session`}
                className="relative shrink-0 rounded-full transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
              >
                <span aria-hidden="true" className="absolute -inset-1.5 rounded-full" />
                {destinationAvatar}
              </button>
            ) : (
              destinationAvatar
            )}
            <span className="truncate">{destinationDisplayName}</span>
          </>
        ) : (
          senderDisplayName
        )}
      </div>
      <div className="text-foreground pb-3 text-base">
        {/* The tint is the only visual difference from a normal assistant
            reply -- it marks the words as a teammate's, not this agent's. */}
        <div className="mt-1 rounded-lg bg-muted/60 px-3.5 py-2.5">
          <SmartText text={displayText} />
        </div>
      </div>
      <div className="flex h-[30px] items-center gap-2 -mt-2 mb-1">
        <span className="text-xs text-muted-foreground">
          {createdAt && (
            <>
              <MessageTime date={createdAt} />
              {" · "}
            </>
          )}
          {threadStatus && (
            <>
              <span className={`font-medium ${STATUS_TONE_CLS[threadStatus.tone]}`}>
                {threadStatus.label}
              </span>
              {" · "}
            </>
          )}
          {path ? (
            <button
              onClick={() => navigate(path)}
              className="underline hover:text-foreground"
              title={identitySessionKey}
            >
              {routeLabel}
            </button>
          ) : (
            <span title={identitySessionKey}>{routeLabel}</span>
          )}
        </span>
        <MessageCopyButton text={displayText} />
        {!embedded && <MessageOverflowMenu />}
      </div>
    </>
  );

  return (
    <div className="flex items-start gap-3">
      {!squeezed && (
        <img
          src={senderAvatarUrl}
          alt={senderDisplayName}
          onError={handleAvatarError(senderAgent ?? { name: senderDisplayName })}
          className="mt-3 h-8 w-8 shrink-0 rounded-full object-cover ring-2 ring-card shadow-sm"
          draggable={false}
        />
      )}
      {embedded ? (
        <div className="group flex-1 min-w-0">{inner}</div>
      ) : (
        <MessagePrimitive.Root className="group flex-1 min-w-0">{inner}</MessagePrimitive.Root>
      )}
    </div>
  );
});
