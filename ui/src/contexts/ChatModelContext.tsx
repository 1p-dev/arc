/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo, type ReactNode } from "react";
import { useAgentList } from "@/monitors/hooks";
import { useGateway } from "@/gateway/hooks";

/**
 * Provides model selection for the chat composer.
 *
 * - `activeModel`: session-level override (set via /model command)
 * - `effectiveModel`: resolved model (session override > per-agent > global default)
 */

type SendFn = (text: string, displayText?: string) => void;

/**
 * Session-mode overrides deferred until the first message of a brand-new chat.
 * The runtime layer drains these and sends them as the `agent` RPC's
 * `sessionOverrides` bag, so the session is born already in the chosen mode --
 * no premature `/model` / `/think` / `/fast` command turns before the user has
 * typed. Keys mirror the gateway's validated override set (model, thinkingLevel,
 * fastMode, ...) and the bag is open for future options.
 */
export interface SessionOverridesDraft {
  /** `provider/model` ref to bake into the new session, if picked. */
  model?: string;
  /** Thinking/effort level (e.g. "high", "xhigh"). */
  thinkingLevel?: string;
  /** Fast-mode toggle (model-specific; ignored by models that don't use it). */
  fastMode?: boolean;
  [key: string]: unknown;
}

interface ChatModelContextValue {
  /** The model currently active for this session, or null (use default). */
  activeModel: string | null;
  /** Resolved model: session override > per-agent model > global default. */
  effectiveModel: string | null;
  /** The global default model (from config), regardless of session/agent override. */
  defaultModel: string | null;
  /** True once the authoritative route for this context has responded, so
   *  `effectiveModel` is the final value rather than a transient fallback. The
   *  picker keeps its trigger label hidden until this flips, so a fresh chat
   *  never flashes the global default (e.g. "haiku") before the agent's routed
   *  model lands. */
  modelReady: boolean;
  /** Select a model. Sends `/model` immediately on a live chat; on a not-yet-
   *  started chat it only records the choice (the first message carries it). */
  selectModel: (modelId: string | null) => void;
  /** Set the effort level. Sends `/think` live; defers on a new chat. */
  selectEffort: (level: string) => void;
  /** Toggle fast mode. Sends `/fast` live; defers on a new chat. */
  selectFast: (on: boolean) => void;
  /** Restore a model override from the server (sets activeModel without sending /model). */
  restoreModel: (modelId: string | null) => void;
  /** Runtime-only: read and clear the overrides deferred for a new chat's first
   *  turn. Returns an empty object when nothing was deferred. */
  consumePendingSessionSettings: () => SessionOverridesDraft;
}

const ChatModelCtx = createContext<ChatModelContextValue | null>(null);

/**
 * Internal context for wiring the send function from the runtime layer.
 * Kept separate so the provider tree doesn't re-render on every send ref change.
 */
const SendRefCtx = createContext<React.MutableRefObject<SendFn | null>>({ current: null });

/**
 * Internal context flagging whether the chat has a live (committed) session.
 * The runtime layer sets this true for an existing session and once the first
 * message of a new chat is sent. Until then, picker selections defer instead of
 * firing command turns. A ref so flipping it never re-renders the tree.
 */
const ChatStartedRefCtx = createContext<React.MutableRefObject<boolean>>({ current: false });

interface RoutingTestPayload {
  route?: { primary?: { provider?: string; model?: string } };
}

function routePrimary(payload: unknown): string | null {
  const primary = (payload as RoutingTestPayload | undefined)?.route?.primary;
  return primary?.provider && primary?.model ? `${primary.provider}/${primary.model}` : null;
}

export function ChatModelProvider({ agentId, children }: { agentId?: string; children: ReactNode }) {
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const sendRef = useRef<SendFn | null>(null);
  // Whether the chat has a live session yet. Wired by AgentRuntimeProvider.
  const chatStartedRef = useRef(false);
  // Picker settings chosen before the first message of a new chat. Drained by
  // the runtime when it sends that turn so the session is born in this mode.
  const pendingRef = useRef<SessionOverridesDraft>({});
  const agents = useAgentList();
  const gw = useGateway();
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [routedModel, setRoutedModel] = useState<string | null>(null);
  // Whether each routing.test has responded at least once. Used to gate the
  // picker's trigger label (see `modelReady`). One-way latches: once a route
  // has answered we never flip back to "loading", so a later refetch (config
  // change / reconnect) doesn't re-hide the label.
  const [defaultFetched, setDefaultFetched] = useState(false);
  const [routedFetched, setRoutedFetched] = useState(false);

  // Resolve the default + this agent's routed model via the Model Router
  // (routing.test is a pure simulation of the live resolution, so per-agent
  // rules and the implicit default are both covered). Refetch on routing
  // changes (routing.event), config hot-applies, and reconnect.
  useEffect(() => {
    const fetchDefault = () => {
      if (gw.status !== "connected") return;
      gw.request("routing.test", { context: {} }).then((res) => {
        if (res.ok) setDefaultModel(routePrimary(res.payload));
        setDefaultFetched(true);
      });
      if (agentId) {
        gw.request("routing.test", { context: { agentId } }).then((res) => {
          if (res.ok) setRoutedModel(routePrimary(res.payload));
          setRoutedFetched(true);
        });
      } else {
        setRoutedModel(null);
      }
    };
    fetchDefault();
    const unsubConfig = gw.on("config.changed", fetchDefault);
    const unsubRouting = gw.on("routing.event", (event: unknown) => {
      // Only re-resolve on events that change resolution (not per-message
      // route.resolved noise).
      const type = (event as { type?: string } | undefined)?.type;
      if (type && type !== "route.resolved") fetchDefault();
    });
    const unsubStatus = gw.onStatus((s) => {
      if (s === "connected") fetchDefault();
    });
    return () => {
      unsubConfig();
      unsubRouting();
      unsubStatus();
    };
  }, [gw, agentId]);

  // Fallback for older payloads: the agents monitor used to carry a per-agent
  // model from config; routing.test supersedes it.
  const agentModel = useMemo(() => {
    if (!agentId) return null;
    const agent = agents.find((a) => a.id === agentId);
    return agent?.model ?? null;
  }, [agentId, agents]);

  // Resolution chain: session override > routed (agent rules) > legacy agent
  // field > global default.
  const effectiveModel = activeModel ?? routedModel ?? agentModel ?? defaultModel;

  // The model is "ready" to show once nothing higher-priority can still arrive
  // and flip the label. An explicit session override is authoritative on its
  // own; otherwise wait for the global default route AND (on an agent chat) the
  // agent's own route, since the agent route outranks the default and lands a
  // beat later -- that lag is exactly the haiku-then-real flash.
  const modelReady = activeModel != null || (defaultFetched && (!agentId || routedFetched));

  const selectModel = useCallback((modelId: string | null) => {
    setActiveModel(modelId);
    if (modelId && chatStartedRef.current && sendRef.current) {
      // Live chat: switch immediately (goes through the directive handler, with
      // the context-window guard + directive-only short-circuit).
      sendRef.current(`/model ${modelId}`, `/model ${modelId.split("/").pop()}`);
    } else if (modelId) {
      // New chat with no session yet: record it; the first message carries it in
      // the agent call's sessionOverrides so no command turn fires up front.
      pendingRef.current.model = modelId;
    }
  }, []);

  const selectEffort = useCallback((level: string) => {
    if (chatStartedRef.current && sendRef.current) {
      sendRef.current(`/think ${level}`, `/think ${level}`);
    } else {
      pendingRef.current.thinkingLevel = level;
    }
  }, []);

  const selectFast = useCallback((on: boolean) => {
    if (chatStartedRef.current && sendRef.current) {
      sendRef.current(on ? "/fast on" : "/fast off", on ? "/fast on" : "/fast off");
    } else {
      pendingRef.current.fastMode = on;
    }
  }, []);

  const consumePendingSessionSettings = useCallback((): SessionOverridesDraft => {
    const drained = pendingRef.current;
    pendingRef.current = {};
    return drained;
  }, []);

  const restoreModel = useCallback((modelId: string | null) => {
    setActiveModel(modelId);
  }, []);

  return (
    <ChatStartedRefCtx.Provider value={chatStartedRef}>
      <SendRefCtx.Provider value={sendRef}>
        <ChatModelCtx.Provider
          value={{
            activeModel,
            effectiveModel,
            defaultModel,
            modelReady,
            selectModel,
            selectEffort,
            selectFast,
            restoreModel,
            consumePendingSessionSettings,
          }}
        >
          {children}
        </ChatModelCtx.Provider>
      </SendRefCtx.Provider>
    </ChatStartedRefCtx.Provider>
  );
}

export function useChatModel(): ChatModelContextValue {
  const ctx = useContext(ChatModelCtx);
  if (!ctx) throw new Error("useChatModel must be used within ChatModelProvider");
  return ctx;
}

/**
 * Non-throwing variant: returns null when rendered outside a ChatModelProvider.
 * Used by surfaces that may render in non-chat trees -- e.g. the in-chat error
 * card, which lives inside the thread (with a provider) today but shouldn't
 * hard-crash if reused elsewhere. The caller hides the model-switch affordance
 * when this is null.
 */
export function useChatModelOptional(): ChatModelContextValue | null {
  return useContext(ChatModelCtx);
}

/** Used by the runtime layer to wire the send function. */
export function useChatModelSendRef(): React.MutableRefObject<SendFn | null> {
  return useContext(SendRefCtx);
}

/** Used by the runtime layer to flag when the chat has a live session, so the
 *  picker switches from "defer until first message" to "switch immediately". */
export function useChatModelChatStartedRef(): React.MutableRefObject<boolean> {
  return useContext(ChatStartedRefCtx);
}