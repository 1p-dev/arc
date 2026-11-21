/* eslint-disable react-refresh/only-export-components */
import { newChatSessionKey } from "@/lib/harness-agents";
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { GatewayContext } from "@/gateway/store";
import { useProject } from "@/contexts/ProjectContext";
import {
  ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY,
  initialSidebarAgentIdForPath,
  normaliseSidebarAgentSelection,
  readSidebarAgentSelection,
  writeSidebarAgentSelection,
} from "@/lib/sidebar-agent-scope";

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
  /** Transcript seq(s) from `__playerOne.seq`. Carried so the seeded first paint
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
  /** Provider-native Reply marker for the user bubble. */
  replyToMessage?: boolean;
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
   * fresh key. Pass an agentId to select a specific agent; otherwise default
   * to main unless the sidebar is intentionally showing all agents. */
  resetChat: (agentId?: string) => void;
  /** Fork a session: copy transcript up to the given transcript seq and return the new session key. */
  forkSession: (sourceSessionKey: string, transcriptSeq?: number) => Promise<ForkResult>;
  /** Display title for the active chat session (set by the chat page). */
  chatTitle: string | null;
  /** Update the display title for the active chat session. */
  setChatTitle: (title: string | null) => void;
  /**
   * The shared sidebar agent selection. Agent pages and the new-chat surface
   * synchronise their URL and pickers with it; other pages retain it as their
   * sidebar scope. Null means "all agents". The
   * selection is stored independently for each project across reloads.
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
  return newChatSessionKey(agentId);
}

function initialSidebarAgentSelection(projectId: string): string | null {
  const storedAgentId = readSidebarAgentSelection(projectId);
  try {
    return initialSidebarAgentIdForPath(window.location.pathname, storedAgentId);
  } catch {
    return storedAgentId;
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const SessionContextInner = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const { enabled: projectsEnabled, allProjects, lastProjectId } = useProject();
  const sidebarAgentScopeKey = projectsEnabled && allProjects
    ? ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY
    : lastProjectId;
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [chatNonce, setChatNonce] = useState(0);
  const [chatActive, setChatActive] = useState(false);
  const [chatTitle, setChatTitle] = useState<string | null>(null);
  // The sidebar selector is the shared agent authority. Keep one selection per
  // project so routes without an agent can restore it synchronously on reload.
  const [agentSelection, setAgentSelection] = useState(() => ({
    projectId: sidebarAgentScopeKey,
    agentId: initialSidebarAgentSelection(sidebarAgentScopeKey),
  }));
  if (agentSelection.projectId !== sidebarAgentScopeKey) {
    setAgentSelection({
      projectId: sidebarAgentScopeKey,
      agentId: initialSidebarAgentSelection(sidebarAgentScopeKey),
    });
  }
  const selectedAgentId = normaliseSidebarAgentSelection(agentSelection.projectId === sidebarAgentScopeKey
    ? agentSelection.agentId
    : initialSidebarAgentSelection(sidebarAgentScopeKey));
  const setSelectedAgentId = useCallback((agentId: string | null) => {
    const safeAgentId = normaliseSidebarAgentSelection(agentId);
    writeSidebarAgentSelection(sidebarAgentScopeKey, safeAgentId);
    setAgentSelection({ projectId: sidebarAgentScopeKey, agentId: safeAgentId });
  }, [sidebarAgentScopeKey]);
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
    const safeAgentId = normaliseSidebarAgentSelection(agentId) ?? "main";
    fetchRef.current++;
    setLoading(false);
    setActiveSession({
      key: generateSessionKey(safeAgentId),
      agentId: safeAgentId,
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
    // Keep the established default-to-main reset, except when null represents
    // the operator's intentional all-agents scope. A blank chat can compose
    // with main without replacing that scope. The typeof guard also ignores
    // an accidental event object.
    if (typeof agentId === "string") {
      setSelectedAgentId(agentId);
    } else if (selectedAgentId !== null) {
      setSelectedAgentId("main");
    }
    setChatNonce((n) => n + 1);
  }, [clearSession, selectedAgentId, setSelectedAgentId]);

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

/** The session context when there is one; null outside the provider (a
 *  surface rendered on its own, as in a test). */
export function useOptionalSession(): SessionContextValue | null {
  return useContext(SessionContextInner);
}
