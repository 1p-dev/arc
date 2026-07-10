// Team chat: a message another agent sent into this session (sessions_send /
// A2A reply steps). Stored role is "user" so the model treats it as input,
// but it is NOT operator content. Renders exactly like a normal assistant
// reply -- the sending agent's avatar, name, and layout -- with a tinted body
// so it reads as a teammate speaking rather than this session's own agent,
// and a "via session" footer link (in the model-name slot, before the copy
// button) to the sender's session. Routed here by UserMessage via
// `metadata.custom.interSession` (gateway `provenance.kind === "inter_session"`).
import { memo, useContext, useMemo } from "react";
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

/** A teammate's reply carried inside a `sessions_send`-family tool result
 *  (`{status:"ok", reply, sessionKey}`). The reply text lives ONLY there --
 *  it is never persisted into the requester's transcript -- so the thread
 *  renders it as a team-chat message under the tool pill. Without this the
 *  operator only sees the reply if the agent quotes it in its next turn
 *  (which a restart or a lazy relay silently drops). */
export function extractTeammateReplyFromToolResult(
  toolName: string | undefined,
  result: unknown,
): { reply: string; sessionKey?: string } | null {
  if (!toolName || !/(^|_)sessions_send$/.test(toolName)) return null;
  if (typeof result !== "string" || !result.trim()) return null;
  try {
    const data = JSON.parse(result) as { status?: string; reply?: string; sessionKey?: string };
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
  sourceSessionKey,
  text,
  createdAt,
  statusNote,
  teamChat,
  embedded,
}: TeamChatMessageCardProps) {
  const navigate = useNavigate();
  const squeezed = useContext(CompactLayoutContext);
  const agents = useAgentList();
  const identitySessionKey =
    teamChat?.direction === "outgoing"
      ? teamChat.toSessionKey
      : teamChat?.fromSessionKey ?? sourceSessionKey;
  const parsedSession = parseSourceSession(identitySessionKey);
  const agentId =
    teamChat?.direction === "outgoing"
      ? teamChat.toAgentId
      : teamChat?.fromAgentId ?? parsedSession.agentId;
  const path = parsedSession.path;
  const senderAgent = useMemo(
    () => agents.find((a) => a.id === agentId) ?? { id: agentId ?? "agent" },
    [agents, agentId],
  );
  const senderDisplayName =
    (senderAgent as { name?: string; identity?: { name?: string } }).identity?.name ??
    (senderAgent as { name?: string }).name ??
    agentId ??
    "Agent";
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  const heading =
    teamChat?.direction === "outgoing"
      ? `To ${senderDisplayName}`
      : teamChat?.direction === "notice"
        ? "Team chat"
        : senderDisplayName;
  const threadStatus: TeamChatStatusNote | undefined = teamChat?.paused
    ? { label: "Thread paused", tone: "warn" }
    : teamChat?.notice === "thread_resumed"
      ? { label: "Thread resumed", tone: "ok" }
      : teamChat?.notice === "thread_closed"
        ? { label: "Thread closed", tone: "warn" }
        : statusNote;
  const routeLabel = teamChat?.direction === "outgoing" ? "to session" : "via session";

  const inner = (
    <>
      <div className="text-xs font-semibold text-foreground leading-tight pt-3 tracking-tight">
        {heading}
      </div>
      <div className="text-foreground pb-3 text-base">
        {/* The tint is the only visual difference from a normal assistant
            reply -- it marks the words as a teammate's, not this agent's. */}
        <div className="mt-1 rounded-lg bg-muted/60 px-3.5 py-2.5">
          <SmartText text={text} />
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
        <MessageCopyButton text={text} />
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
          className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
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
