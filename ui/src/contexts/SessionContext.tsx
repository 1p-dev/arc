/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { extractSeedMeta } from "@/lib/message-converter";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single content block inside a chat.history message. */
export interface ChatContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  arguments?: string;
  tool_use_id?: string;
  content?: string | ChatContentBlock[];
  is_error?: boolean;
  [key: string]: unknown;
}

/** Raw message shape returned by the `chat.history` RPC. */
interface ChatHistoryMessage {
  role: string;
  content?: string | ChatContentBlock[];
  text?: string;
  [key: string]: unknown;
}

/** Message shape for thread initialisation -- preserves rich content blocks. */
export interface SessionMessage {
  role: "user" | "assistant" | "system";
  content: string | ChatContentBlock[];
  id?: string;
  createdAt?: Date;
  /** Transcript seq(s) from `__openclaw.seq`. Carried so the seeded first paint
   *  keys messages identically to useChatSync's force-fetch -- no remount. */
  transcriptSeqs?: number[];
  /** Assistant model + usage, carried so the footer (model label, copy, overflow
   *  menu) renders on the first paint instead of popping in after the fetch. */
  model?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** Compaction boundary marker -- carried so a seeded `system` row renders the
   *  divider on the first paint rather than flicking in on the later fetch. */
  compaction?: { id?: string };
}

export interface ActiveSession {
  /** The session key used for the `agent` RPC. */
  key: string;
  /** The agent id extracted from the session key (if parseable). */
  agentId: string | null;
  /** Messages loaded from the session transcript. Empty for new sessions. */
  messages: SessionMessage[];
}

interface ForkResult {
  sessionKey: string;
  title: string;
  messagesCopied: number;
}

interface SessionContextValue {
  /** The currently active session, or null if none is selected. */
  activeSession: ActiveSession | null;
  /** Whether session history is currently being fetched. */
  loading: boolean;
  /** Monotonic counter bumped on every resetChat; used as a React key to remount the chat runtime. */
  chatNonce: number;
  /** True when a conversation is in progress (messages sent without an explicit session). Set by the chat page. */
  chatActive: boolean;
  /** Mark the implicit chat as active (messages have been sent). */
  setChatActive: (active: boolean) => void;
  /** Continue an existing session: fetches full history and sets active. */
  continueSession: (sessionKey: string) => Promise<void>;
  /** Start a fresh session for an agent (generates a new key, no history). */
  newSession: (agentId: string) => void;
  /** Clear the active session entirely. */
  clearSession: () => void;
  /** Clear the session AND bump chatNonce so the chat runtime remounts with a fresh key. */
  resetChat: () => void;
  /** Fork a session: copy transcript up to the given transcript seq and return the new session key. */
  forkSession: (sourceSessionKey: string, transcriptSeq?: number) => Promise<ForkResult>;
  /** Display title for the active chat session (set by the chat page). */
  chatTitle: string | null;
  /** Update the display title for the active chat session. */
  setChatTitle: (title: string | null) => void;
  /**
   * The agent the operator is currently composing for / viewing on the chat
   * surface. Set by Index.tsx from the agent selector (or the active session),
   * read by the Sidebar so its pinned + recent lists scope to that agent.
   * Null means "no scope" (show every agent's chats) -- Index clears it on
   * unmount so the filter is a property of the chat surface, not global.
   */
  selectedAgentId: string | null;
  /** Set the chat-surface agent scope (null = no scope). */
  setSelectedAgentId: (agentId: string | null) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract agent id from session key format `agent:<agentId>:<rest>`. */
export function parseAgentIdFromKey(key: string): string | null {
  const parts = key.split(":");
  if (parts.length >= 2 && parts[0] === "agent") return parts[1];
  return null;
}

function generateSessionKey(agentId: string): string {
  return `agent:${agentId}:aa:${crypto.randomUUID()}`;
}

/** Extract content from a chat.history message, preserving rich blocks. */
function extractContent(msg: ChatHistoryMessage): string | ChatContentBlock[] | null {
  // Array content -- preserve as-is for rich rendering
  if (Array.isArray(msg.content) && msg.content.length > 0) {
    return msg.content;
  }

  // String content
  if (typeof msg.content === "string" && msg.content) return msg.content;

  // Fallback to .text field (some transcript formats use this)
  if (typeof msg.text === "string" && msg.text) return msg.text;

  return null;
}

/** Fetch full session history via the `chat.history` RPC. */
async function fetchChatHistory(
  gw: GatewayClient,
  sessionKey: string,
): Promise<SessionMessage[]> {
  const res = await gw.request("chat.history", {
    sessionKey,
    // Matches useChatSync's HISTORY_FETCH_LIMIT. (This seed fetch is slated for
    // removal under the single-loader work; kept in sync until then.)
    limit: 175,
  });
  if (!res.ok || !res.payload) {
    throw new Error(
      (res.error as { message?: string } | undefined)?.message ?? "chat.history failed",
    );
  }
  const payload = res.payload as { messages?: ChatHistoryMessage[] };
  const raw = payload.messages ?? [];

  const messages: SessionMessage[] = [];
  for (const msg of raw) {
    const meta = extractSeedMeta(msg as Record<string, unknown>);
    // Include compaction boundary markers (role "system") so the divider seeds
    // on the first paint; they carry no display content (the divider renders
    // from metadata), so they bypass the content check below.
    if (msg.role !== "user" && msg.role !== "assistant" && !meta.compaction) continue;
    const content = meta.compaction ? "" : extractContent(msg);
    if (content == null) continue;
    const rawTs = msg.timestamp ?? msg.createdAt ?? msg.created_at;
    const createdAt = rawTs ? new Date(rawTs as string | number) : undefined;
    messages.push({
      role: msg.role as SessionMessage["role"],
      content,
      createdAt,
      id: meta.messageId,
      transcriptSeqs: meta.transcriptSeqs,
      model: meta.model,
      usage: meta.usage,
      compaction: meta.compaction,
    });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const SessionContextInner = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [chatNonce, setChatNonce] = useState(0);
  const [chatActive, setChatActive] = useState(false);
  const [chatTitle, setChatTitle] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const continueSession = useCallback(
    async (sessionKey: string) => {
      const id = ++fetchRef.current;
      setLoading(true);

      try {
        const messages = await fetchChatHistory(gw, sessionKey);
        if (id !== fetchRef.current) return; // stale

        setActiveSession({
          key: sessionKey,
          agentId: parseAgentIdFromKey(sessionKey),
          messages,
        });
      } catch {
        if (id !== fetchRef.current) return;
        // Even if history fetch fails, set the session so we can still continue
        // (the agent RPC will load full context from disk).
        setActiveSession({
          key: sessionKey,
          agentId: parseAgentIdFromKey(sessionKey),
          messages: [],
        });
      } finally {
        if (id === fetchRef.current) setLoading(false);
      }
    },
    [gw],
  );

  const newSession = useCallback((agentId: string) => {
    fetchRef.current++;
    setLoading(false);
    setActiveSession({
      key: generateSessionKey(agentId),
      agentId,
      messages: [],
    });
  }, []);

  const clearSession = useCallback(() => {
    fetchRef.current++;
    setLoading(false);
    setActiveSession(null);
    setChatTitle(null);
  }, []);

  const resetChat = useCallback(() => {
    clearSession();
    setChatActive(false);
    setChatNonce((n) => n + 1);
  }, [clearSession]);

  const forkSession = useCallback(
    async (sourceSessionKey: string, transcriptSeq?: number): Promise<ForkResult> => {
      const res = await gw.request("chat.fork", {
        sourceSessionKey,
        ...(transcriptSeq != null ? { transcriptSeq } : {}),
      });
      if (!res.ok || !res.payload) {
        const msg = (res.error as { message?: string } | undefined)?.message ?? "Fork failed";
        throw new Error(msg);
      }
      const payload = res.payload as { sessionKey: string; title: string; messagesCopied: number };
      return {
        sessionKey: payload.sessionKey,
        title: payload.title,
        messagesCopied: payload.messagesCopied,
      };
    },
    [gw],
  );

  return (
    <SessionContextInner.Provider
      value={{ activeSession, loading, chatNonce, chatActive, setChatActive, continueSession, newSession, clearSession, resetChat, forkSession, chatTitle, setChatTitle, selectedAgentId, setSelectedAgentId }}
    >
      {children}
    </SessionContextInner.Provider>
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContextInner);
  if (!ctx) throw new Error("useSession must be used within SessionProvider");
  return ctx;
}