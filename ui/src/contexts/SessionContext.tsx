/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { GatewayContext } from "@/gateway/store";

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

/** Message shape for thread initialisation -- preserves rich content blocks. */
export interface SessionMessage {
  role: "user" | "assistant" | "system";
  content: string | ChatContentBlock[];
  id?: string;
  createdAt?: Date;
  /** Transcript seq(s) from `__openclaw.seq`. Carried so the seeded first paint
   *  keys messages identically to useChatSync's force-fetch -- no remount. */
  transcriptSeqs?: number[];
  /** Assistant provider/model + usage, carried so the footer (model label, copy, overflow
   *  menu) renders on the first paint instead of popping in after the fetch. */
  provider?: string;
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
  /** Continue an existing session: records it active. useChatSync loads its history. */
  continueSession: (sessionKey: string) => Promise<void>;
  /** Start a fresh session for an agent (generates a new key, no history). */
  newSession: (agentId: string) => void;
  /** Clear the active session entirely. */
  clearSession: () => void;
  /** Clear the session AND bump chatNonce so the chat runtime remounts with a
   * fresh key. Pass an agentId to start the fresh chat scoped to that agent;
   * defaults to main. */
  resetChat: (agentId?: string) => void;
  /** Fork a session: copy transcript up to the given transcript seq and return the new session key. */
  forkSession: (sourceSessionKey: string, transcriptSeq?: number) => Promise<ForkResult>;
  /** Display title for the active chat session (set by the chat page). */
  chatTitle: string | null;
  /** Update the display title for the active chat session. */
  setChatTitle: (title: string | null) => void;
  /**
   * The agent the operator is currently composing for / viewing. Set by
   * Index.tsx from the agent selector (or the active session) and by
   * AgentDetail when an agent page is opened, read by the Sidebar so its
   * pinned + recent lists and the New-chat target scope to that agent.
   * Null means "no scope" (show every agent's chats). The scope persists
   * across navigation until another surface (or the sidebar picker) sets it.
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
  // Default to "main" so the global Sidebar's first scoped fetch already matches
  // the agent a fresh chat composes for. Starting at null made the Sidebar fetch
  // the all-agents view on first load and then snap to main once the chat page
  // published its selection -- the "wrong set of chats" flash. main is the
  // canonical default agent (resetChat returns here too); any surface that wants
  // a different scope sets it explicitly.
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>("main");
  const fetchRef = useRef(0);

  // useChatSync is the single authoritative loader for the thread: it fetches
  // chat.history itself and drives the open skeleton via its isLoadingHistory
  // signal. continueSession therefore only records which session is active --
  // no redundant chat.history fetch here, and no lossy seed (it dropped
  // toolResult rows) racing the live load. Messages stay empty; the runtime
  // loads them. Returns a resolved promise to keep the Promise<void> contract.
  const continueSession = useCallback(
    (sessionKey: string): Promise<void> => {
      fetchRef.current++;
      setLoading(false);
      setActiveSession({
        key: sessionKey,
        agentId: parseAgentIdFromKey(sessionKey),
        messages: [],
      });
      return Promise.resolve();
    },
    [],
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

  const resetChat = useCallback((agentId?: string) => {
    clearSession();
    setChatActive(false);
    // A fresh chat starts scoped to the given agent, defaulting to main --
    // without this the surface keeps whatever agent was last scoped (e.g. a
    // coordinator from a job chat). The typeof guard keeps a future
    // `onClick={resetChat}` from smuggling an event object in as the id.
    setSelectedAgentId(typeof agentId === "string" ? agentId : "main");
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
