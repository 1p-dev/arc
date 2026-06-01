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

interface ChatModelContextValue {
  /** The model currently active for this session, or null (use default). */
  activeModel: string | null;
  /** Resolved model: session override > per-agent model > global default. */
  effectiveModel: string | null;
  /** Select a model -- sends the `/model` command immediately if a sender is wired. */
  selectModel: (modelId: string | null) => void;
  /** Restore a model override from the server (sets activeModel without sending /model). */
  restoreModel: (modelId: string | null) => void;
}

const ChatModelCtx = createContext<ChatModelContextValue | null>(null);

/**
 * Internal context for wiring the send function from the runtime layer.
 * Kept separate so the provider tree doesn't re-render on every send ref change.
 */
const SendRefCtx = createContext<React.MutableRefObject<SendFn | null>>({ current: null });

interface ConfigPayload {
  config?: {
    agents?: {
      defaults?: {
        model?: string | { primary?: string };
      };
    };
  };
}

export function ChatModelProvider({ agentId, children }: { agentId?: string; children: ReactNode }) {
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const sendRef = useRef<SendFn | null>(null);
  const agents = useAgentList();
  const gw = useGateway();
  const [defaultModel, setDefaultModel] = useState<string | null>(null);

  // Fetch global default model from config
  useEffect(() => {
    if (gw.status !== "connected") return;
    gw.request("config.get", {}).then((res) => {
      if (!res.ok) return;
      const payload = res.payload as ConfigPayload;
      const model = payload.config?.agents?.defaults?.model;
      if (typeof model === "string") setDefaultModel(model);
      else if (model?.primary) setDefaultModel(model.primary);
      else setDefaultModel(null);
    });
  }, [gw]);

  // Resolve per-agent model
  const agentModel = useMemo(() => {
    if (!agentId) return null;
    const agent = agents.find((a) => a.id === agentId);
    return agent?.model ?? null;
  }, [agentId, agents]);

  // Resolution chain: session override > per-agent > global default
  const effectiveModel = activeModel ?? agentModel ?? defaultModel;

  const selectModel = useCallback((modelId: string | null) => {
    setActiveModel(modelId);
    if (modelId && sendRef.current) {
      sendRef.current(`/model ${modelId}`, `/model ${modelId.split("/").pop()}`);
    }
  }, []);

  const restoreModel = useCallback((modelId: string | null) => {
    setActiveModel(modelId);
  }, []);

  return (
    <SendRefCtx.Provider value={sendRef}>
      <ChatModelCtx.Provider value={{ activeModel, effectiveModel, selectModel, restoreModel }}>
        {children}
      </ChatModelCtx.Provider>
    </SendRefCtx.Provider>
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