import { createContext, useContext, useState, useCallback, useRef, type ReactNode } from "react";

/**
 * Provides model selection for the chat composer.
 *
 * - `activeModel`: the currently selected model (persists across messages)
 * - `sendModelCommand`: sends `/model <id>` immediately when set by the parent
 */

type SendFn = (text: string, displayText?: string) => void;

interface ChatModelContextValue {
  /** The model currently active for this session, or null (use default). */
  activeModel: string | null;
  /** Select a model -- sends the `/model` command immediately if a sender is wired. */
  selectModel: (modelId: string | null) => void;
}

const ChatModelCtx = createContext<ChatModelContextValue | null>(null);

/**
 * Internal context for wiring the send function from the runtime layer.
 * Kept separate so the provider tree doesn't re-render on every send ref change.
 */
const SendRefCtx = createContext<React.RefObject<SendFn | null>>({ current: null });

export function ChatModelProvider({ children }: { children: ReactNode }) {
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const sendRef = useRef<SendFn | null>(null);

  const selectModel = useCallback((modelId: string | null) => {
    setActiveModel(modelId);
    if (modelId && sendRef.current) {
      sendRef.current(`/model ${modelId}`, `/model ${modelId.split("/").pop()}`);
    }
  }, []);

  return (
    <SendRefCtx.Provider value={sendRef}>
      <ChatModelCtx.Provider value={{ activeModel, selectModel }}>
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

/** Used by the runtime layer to wire the send function. */
export function useChatModelSendRef(): React.RefObject<SendFn | null> {
  return useContext(SendRefCtx);
}
