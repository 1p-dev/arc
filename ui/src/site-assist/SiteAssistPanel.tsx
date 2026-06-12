// ---------------------------------------------------------------------------
// Site Assist -- the side panel chat
// ---------------------------------------------------------------------------
//
// A continual chat with the main agent, rendered beside whatever page the
// operator is viewing. Every send carries a "Site context" block (built from
// the active definition at send time) via extraSystemPrompt, so the agent
// always knows which surface the operator is looking at. The session key is
// persisted, so the conversation continues across pages and reloads, and the
// same session is visible in the normal chat list.

import { Maximize2, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useAui } from "@assistant-ui/store";
import {
  AgentRuntimeProvider,
  useChatComposer,
  type TransformUserMessage,
} from "@/components/assistant-ui/AgentRuntimeProvider";
import Thread from "@/components/assistant-ui/thread";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useAgentList } from "@/monitors/hooks";
import { buildSiteContextPrompt } from "./prompt";
import { takeSiteAssistTurn, useSiteAssist } from "./SiteAssistContext";

/** Build the Site context block from the live snapshot at send time. Module
 *  scope keeps the reference stable across renders (the runtime re-inits when
 *  transform props change identity). */
const transformUserMessage: TransformUserMessage = ({ text }) => ({
  text,
  extraSystemPrompt: buildSiteContextPrompt(takeSiteAssistTurn()),
});

/** Consumes queued opening prompts (predefined, computed, or typed) once the
 *  chat runtime is mounted: `send` fires immediately with the Site context
 *  attached; `draft` prefills the composer for the operator to edit. */
function PendingPromptBridge() {
  const { pendingPrompt, consumePendingPrompt } = useSiteAssist();
  const { sendMessage } = useChatComposer();
  const aui = useAui();

  useEffect(() => {
    if (!pendingPrompt) return;
    const prompt = consumePendingPrompt();
    if (!prompt) return;
    if (prompt.mode === "draft") {
      aui.composer().setText(prompt.text);
      return;
    }
    // Programmatic sends bypass transformUserMessage, so attach the Site
    // context explicitly through the same builder.
    void sendMessage(prompt.text, buildSiteContextPrompt(takeSiteAssistTurn()));
  }, [pendingPrompt, consumePendingPrompt, sendMessage, aui]);

  return null;
}

export default function SiteAssistPanel() {
  const {
    isOpen,
    close,
    activeDefinition: def,
    presentation,
    widthPx,
    setPanelWidthPx,
    setResizing,
    sessionKey,
    ensureSessionKey,
    onSessionStarted,
  } = useSiteAssist();
  const agents = useAgentList();
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);

  // Site assist always talks to the main agent (owner territory: config,
  // routing, providers); fall back to the default agent only if no "main".
  const mainAgent =
    agents.find((a) => a.id === "main") ?? agents.find((a) => a.isDefault) ?? agents[0];
  const mainAgentId = mainAgent?.id;

  // Mint + persist the session key as soon as the panel opens (NOT on first
  // send -- programmatic prompt sends bypass onChatStarted, which previously
  // left the key unpersisted so every visit started a fresh session).
  useEffect(() => {
    if (isOpen && !isMobile && mainAgentId && !sessionKey) ensureSessionKey(mainAgentId);
  }, [isOpen, isMobile, mainAgentId, sessionKey, ensureSessionKey]);

  // v1 is desktop-only, like the old ChatWidget FAB -- mobile gets a
  // full-screen overlay treatment in a later phase.
  if (!isOpen || isMobile) return null;

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startW: widthPx };
    setResizing(true);
  };
  const onResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    setPanelWidthPx(dragRef.current.startW + (dragRef.current.startX - e.clientX));
  };
  const onResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    setPanelWidthPx(dragRef.current.startW + (dragRef.current.startX - e.clientX), { persist: true });
    dragRef.current = null;
    setResizing(false);
  };

  // push:    full-height column; the whole app shell shifts left (Layout
  //          applies the margin). Modal-aware offsetting of dialog portals
  //          is a rollout-phase follow-up -- dialogs still centre on the
  //          full viewport for now.
  // squeeze: sits below the topbar; only the content area narrows.
  // overlay: same geometry as squeeze but floats above the page (shadow,
  //          no reflow).
  const top =
    presentation === "push"
      ? "var(--debug-panel-h, 0px)"
      : "calc(var(--debug-panel-h, 0px) + var(--topbar-height))";

  return (
    <aside
      className={`fixed right-0 bottom-0 z-40 flex flex-col bg-card border-l border-border animate-in slide-in-from-right-4 fade-in duration-200 ${
        presentation === "overlay" ? "shadow-2xl" : ""
      }`}
      style={{ width: widthPx, top }}
    >
      {/* Drag handle: the panel's left border, draggable left/right. The
          chosen width persists (easy.siteAssist.v1). */}
      <div
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerUp}
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-20 hover:bg-primary/25 active:bg-primary/40 transition-colors touch-none"
        title="Drag to resize"
      />
      <div className="flex items-center justify-between gap-2 px-3 py-2.5 bg-primary/5 border-b border-border shrink-0">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-foreground truncate">
            {def.panel?.title ?? `${def.title} assistant`}
          </div>
          <div className="text-[11px] text-muted-foreground">Site assist</div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {sessionKey && (
            <button
              onClick={() => {
                close();
                // Same continual session, full chat view.
                navigate(`/chat/${sessionKey.replaceAll(":", "/")}`);
              }}
              className="w-7 h-7 rounded-lg hover:bg-accent flex items-center justify-center transition-colors"
              title="Open in full chat view"
            >
              <Maximize2 className="w-4 h-4 text-muted-foreground" />
            </button>
          )}
          <button
            onClick={close}
            className="w-7 h-7 rounded-lg hover:bg-accent flex items-center justify-center transition-colors"
            title="Close site assist"
          >
            <X className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0">
        {mainAgent && sessionKey ? (
          <ChatModelProvider agentId={mainAgent.id}>
            <AgentRuntimeProvider
              agentName={mainAgent.id}
              sessionKey={sessionKey}
              transformUserMessage={transformUserMessage}
              onChatStarted={onSessionStarted}
              presenceSurface="site-assist"
            >
              <PendingPromptBridge />
              <Thread
                squeezed
                agentName={mainAgent.id}
                placeholder={def.panel?.placeholder ?? "Ask about this page…"}
                welcomeMessage={
                  def.panel?.greeting ? (
                    <p className="text-sm text-muted-foreground text-center px-4">
                      {def.panel.greeting}
                    </p>
                  ) : undefined
                }
              />
            </AgentRuntimeProvider>
          </ChatModelProvider>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Connecting…
          </div>
        )}
      </div>
    </aside>
  );
}
