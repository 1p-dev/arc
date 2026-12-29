// ---------------------------------------------------------------------------
// Site Assist -- the side panel chat
// ---------------------------------------------------------------------------
//
// A continual chat with the main agent, rendered beside whatever page the
// operator is viewing. Every send ends with a hidden site-context marker
// comment (built from the active definition at send time -- see
// site-marker.ts), so the agent always knows which surface the operator is
// looking at. The session key is persisted, so the conversation continues
// across pages and reloads, and the same session is visible in the normal
// chat list.

import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { ArrowUp, Maximize2, PanelRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAui } from "@assistant-ui/store";
import {
  AgentRuntimeProvider,
  useChatComposer,
  useChatHistoryState,
  type TransformUserMessage,
} from "@/components/assistant-ui/AgentRuntimeProvider";
import Thread from "@/components/assistant-ui/thread";
import { ReplyText } from "@/components/assistant-ui/thread/smart-text";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useGateway } from "@/gateway/hooks";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { assignInitialSessionProject } from "@/monitors/projects";
import { ensureSidebarChatInDefaultProject } from "./sidebarChatProject";
import type { ToolEventInfo } from "@/hooks/useChatSync";
import { safeAppPath } from "@/lib/safe-app-path";
import { useAgentList } from "@/monitors/hooks";
import { SIDE_TOGGLE_CLASS } from "@/components/nav/side-toggle";
import { appendSiteMarker, buildSiteMarker } from "./site-marker";
import { restartSiteAssistTurns, takeSiteAssistTurn, useSiteAssist } from "./SiteAssistContext";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";

/** Append the site-context marker to the outgoing text at send time (the
 *  operator's bubble shows displayText, without it). Module scope keeps the
 *  reference stable across renders (the runtime re-inits when transform props
 *  change identity). */
const transformUserMessage: TransformUserMessage = ({ text }) => ({
  text: appendSiteMarker(text, buildSiteMarker(takeSiteAssistTurn())),
  displayText: text,
});

/** The site-assist panel hides its OWN surface attach/detach notices -- they
 *  describe the very panel the operator is looking at, so they are noise here
 *  (they still reach the agent and still show in the full chat view). */
const HIDDEN_NOTICES = ["surface"] as const;

/** Opening agent line for an EMPTY assist chat. */
const ASSIST_INTRO =
  "I can see the page you're working in, so I can help with anything from a quick question to a bigger decision about your setup.";

/** The opening line, shown only when the assist chat has no messages. It rides
 *  the Thread's empty state, so it needs no turn and is never persisted, and it
 *  is gated on history-loading so it never flashes while a resumed conversation
 *  is still being fetched. Matches the squeezed assistant-message look (no
 *  avatar, agent name above the body), and its words are a reply's (ReplyText),
 *  so the chat's text size sizes them as it sizes the replies under it. */
function AssistChatIntro({ agentLabel }: { agentLabel: string }) {
  // Only greets an assist chat that is genuinely empty. Gating on "not
  // loading" showed it for a frame before a resumed conversation landed.
  if (!useHistorySettled()) return null;
  return (
    <div className="flex flex-col px-1">
      <div className="text-xs font-semibold text-foreground leading-tight pt-3 tracking-tight">
        {agentLabel}
      </div>
      <div className="pb-3">
        <ReplyText text={ASSIST_INTRO} />
      </div>
    </div>
  );
}

/** Consumes queued opening prompts (predefined, computed, or typed) once the
 *  chat runtime is mounted: `send` fires immediately with the Site context
 *  attached; `draft` prefills the composer for the operator to edit. */
function PendingPromptBridge({ onSent }: { onSent: () => void }) {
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
    // Programmatic sends bypass transformUserMessage, so append the marker
    // explicitly through the same builder.
    void sendMessage(
      appendSiteMarker(prompt.text, buildSiteMarker(takeSiteAssistTurn())),
      undefined,
      undefined,
      prompt.text,
    );
    onSent();
  }, [pendingPrompt, consumePendingPrompt, sendMessage, aui, onSent]);

  return null;
}

/**
 * Whether the transcript has settled -- painted already, or a fetch that
 * actually ran and finished.
 *
 * `loading` is false BEFORE the fetch starts as well as after it ends, so
 * "not loading" is true at mount. Reading it directly is what let the intro
 * paragraph flash for a frame before a resumed conversation arrived.
 */
function useHistorySettled(): boolean {
  const { loading, messageCount, seededFromRevisitCache, sessionNotFound } = useChatHistoryState();
  const sawLoadingRef = useRef(false);
  if (loading) sawLoadingRef.current = true;
  if (seededFromRevisitCache || messageCount > 0 || sessionNotFound) return true;
  return sawLoadingRef.current && !loading;
}

/**
 * The side chat's transcript. Its key is minted before the first message, so the server has no chat for it until one
 * is sent, nor after the chat was deleted. Both are an empty side chat, ready to write in: the opening line shows in
 * place of the "no longer available" text an opened chat gets, and the next message starts the chat under this key.
 */
function AssistThread({ onNoChat, ...props }: ComponentProps<typeof Thread> & { onNoChat: () => void }) {
  const { messageCount, sessionNotFound } = useChatHistoryState();
  const noChat = sessionNotFound === true && messageCount === 0;
  useEffect(() => {
    if (noChat) onNoChat();
  }, [noChat, onNoChat]);
  return <Thread {...props} emptyNotice={noChat ? props.welcomeMessage : undefined} />;
}

/** The auto-open greeter: an info card plus an input, deliberately doing NO
 *  work -- no session minted, no chat runtime, no history fetch, no presence
 *  attach -- until the operator engages. Submitting upgrades the panel to the
 *  full chat via openWithPrompt (which queues the text for the bridge). */
function GreeterBody() {
  const { activeDefinition, autoOpenDefinition, openWithPrompt } = useSiteAssist();
  const [text, setText] = useState("");
  const intro =
    autoOpenDefinition?.panel?.intro ??
    activeDefinition.panel?.greeting ??
    "Arc can help you with this page, just ask here.";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    setText("");
    openWithPrompt(trimmed);
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 pb-10 text-center">
      <img
        src={PLAYER_ONE_MARK_DATA_URI}
        alt=""
        aria-hidden
        draggable={false}
        className="w-14 h-14 select-none"
      />
      <p className="text-sm text-muted-foreground max-w-[30ch] leading-relaxed">{intro}</p>
      <form
        onSubmit={submit}
        className="w-full max-w-[20rem] flex items-center gap-1.5 rounded-full border border-border bg-background pl-4 pr-1.5 py-1.5 focus-within:border-brand-icon/40 focus-within:shadow-[0_0_0_3px_hsl(var(--brand-icon)/0.12)] transition-all"
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ask anything…"
          className="flex-1 min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
        <button
          type="submit"
          disabled={!text.trim()}
          title="Ask the assistant"
          className="w-8 h-8 shrink-0 rounded-full bg-primary text-primary-foreground flex items-center justify-center hover:bg-primary/90 disabled:opacity-40 transition-colors"
        >
          <ArrowUp className="w-4 h-4" />
        </button>
      </form>
    </div>
  );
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
    panelMode,
    sessionKey,
    ensureSessionKey,
    onSessionStarted,
    aboutFile,
  } = useSiteAssist();
  const agents = useAgentList();
  const isMobile = useIsMobile();
  const gateway = useGateway();
  const navigate = useNavigate();
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  // Whether the transcript has content passing under the title bar. Reported by
  // Thread, which owns the scroll viewport. Gates the title-bar shadow and the
  // top fade: with nothing scrolled under them they are decoration on an edge
  // that is separating nothing. setState is a stable identity, so passing it
  // straight through keeps Thread's effect from re-subscribing each render.
  const [scrolled, setScrolled] = useState(false);
  // Bumped when a prompt button sends on the operator's behalf, so the
  // transcript jumps to the new message instead of leaving it below the fold.
  const [promptSentSignal, setPromptSentSignal] = useState(0);
  const handlePromptSent = useCallback(() => setPromptSentSignal((n) => n + 1), []);

  // Site assist always talks to the main agent (owner territory: config,
  // routing, providers); fall back to the default agent only if no "main".
  const mainAgent =
    agents.find((a) => a.id === "main") ?? agents.find((a) => a.isDefault) ?? agents[0];
  const mainAgentId = mainAgent?.id;

  // page.navigate (via the panel_command tool) moves the page the panel sits
  // beside. Consent is enforced agent-side -- the tool description only
  // permits it on an explicit operator ask; the path must be one of this
  // app's own as the browser resolves it (safeAppPath). Other panel commands need the right-panel
  // workspace, which does not exist in this squeezed context.
  const handleToolComplete = useCallback(
    (info: ToolEventInfo) => {
      if (info.isError || info.toolName !== "panel_command") return;
      if (info.args?.command !== "page.navigate") return;
      const path = info.args?.path;
      const target = safeAppPath(path);
      if (target) navigate(target);
    },
    [navigate],
  );

  // Mint + persist the session key as soon as the CHAT opens (NOT on first
  // send -- programmatic prompt sends bypass onChatStarted, which previously
  // left the key unpersisted so every visit started a fresh session). The
  // greeter deliberately mints nothing.
  // The !isMobile guard here was a leftover from when the panel refused to
  // render on a phone: with it, opening the assistant on a phone showed a panel whose
  // chat body waits on a session key that nothing was ever going to mint, so
  // it drew nothing at all.
  useEffect(() => {
    if (isOpen && panelMode === "chat" && mainAgentId && !sessionKey) ensureSessionKey(mainAgentId);
  }, [isOpen, panelMode, mainAgentId, sessionKey, ensureSessionKey]);

  // Say out loud that this chat belongs to Default, rather than relying on
  // AgentRuntimeProvider happening not to stamp the page's project onto a key
  // it did not mint. Additive by construction: an existing chat is left alone
  // and every failure is swallowed, so the chat works either way and the column
  // default remains the backstop. At the first message, not when the panel
  // opens: the assignment writes the chat's catalogue row, and opening the side
  // chat (or starting one about a file) must leave nothing behind until the
  // person says something (private-repo/1p/plans/panels/ ruling 37).
  const assignedRef = useRef<string | null>(null);
  const assignToDefault = useCallback(() => {
    if (!sessionKey || assignedRef.current === sessionKey) return;
    assignedRef.current = sessionKey;
    void ensureSidebarChatInDefaultProject(
      {
        loadEntry: (sessionKeyToCheck) => loadSessionIndexEntry(gateway, sessionKeyToCheck),
        assign: (sessionKeyToAssign, projectId) => assignInitialSessionProject(gateway, sessionKeyToAssign, projectId),
      },
      sessionKey,
    );
  }, [sessionKey, gateway]);
  const handleChatStarted = useCallback(
    (key: string) => {
      onSessionStarted(key);
      assignToDefault();
    },
    [onSessionStarted, assignToDefault],
  );
  const handleNoChat = useCallback(() => {
    assignedRef.current = null;
    restartSiteAssistTurns();
  }, []);
  const handlePromptSentAndAssign = useCallback(() => {
    handlePromptSent();
    assignToDefault();
  }, [handlePromptSent, assignToDefault]);

  if (!isOpen) return null;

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
  // squeeze: only the content area narrows.
  // overlay: same geometry as squeeze but floats above the page (shadow,
  //          no reflow).
  // There is no top bar at any width (private-repo/1p/plans/ui-shell/, B1 as overturned),
  // so every presentation starts at the top. A phone has the sheet below instead.
  const top = "var(--debug-panel-h, 0px)";

  // The panel's own content: its title bar, the transcript and the composer. On a phone it is the full-height sheet
  // (private-repo/1p/plans/mobile-shell/, section 04: the page's assistant is a button and a sheet, Frank
  // 2026-11-15), opened from its button in the top row; on a desktop it is the column beside the page.
  const content = (
    <>
      {/* relative z-10: the title bar's shadow has to paint OVER the message
          list below it, and the list is a positioned sibling (it anchors the
          fade). Without a stacking order the shadow lands underneath.

          One px taller than the sub-tab strip it lines up with: `h-` is a
          border-box height, so at a flat --subtab-height the bottom border eats
          into the band and lands a pixel above a page's tab underline. */}
      <div
        className={`relative z-10 flex h-[calc(var(--subtab-height)+1px)] shrink-0 items-center justify-between gap-2 px-3 bg-primary/5 border-b border-border transition-shadow ${
          scrolled ? "shadow-sm" : ""
        }`}
      >
        <div className="min-w-0">
          {/* Fades in rather than appearing: the frame can be on screen a beat
              earlier as a blank placeholder, and a title snapping into an empty
              bar reads as a glitch. */}
          <div className="text-sm font-semibold text-foreground truncate animate-in fade-in duration-100">
            {`${def.panel?.title ?? def.title} Chat`}
          </div>
          {/* A conversation started from a file tab says which file it is about (private-repo/1p/plans/panels/ ruling 37). */}
          {aboutFile ? (
            <div className="truncate text-xs text-muted-foreground" title={aboutFile.path}>
              About {aboutFile.path.split("/").pop() || aboutFile.path}
            </div>
          ) : null}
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
          {/* The side chat's toggle at the top right, where Admin's reopens it (SiteAssistButton): one control in one
              place (private-repo/1p/plans/panels/ ruling 31). It replaces the pull-tab that straddled the border halfway down. */}
          <button
            type="button"
            onClick={close}
            title="Close Help"
            aria-label="Close Help"
            aria-expanded={true}
            className={`${SIDE_TOGGLE_CLASS} text-foreground`}
          >
            <PanelRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="relative z-0 flex-1 min-h-0">
        {/* Messages scrolling up dissolve into the panel ground instead of
            being sliced off by the title bar's edge. The middle stop holds the
            card colour for the first third, so the fade reads as a solid lip
            rather than a wash that starts giving way immediately. */}
        <div
          aria-hidden
          className={`pointer-events-none absolute inset-x-0 top-0 z-10 h-12 bg-gradient-to-b from-card via-card/85 to-transparent transition-opacity duration-200 ${
            scrolled ? "opacity-100" : "opacity-0"
          }`}
        />
        {panelMode === "greeter" ? (
          <GreeterBody />
        ) : mainAgent && sessionKey ? (
          <ChatModelProvider agentId={mainAgent.id}>
            <AgentRuntimeProvider
              agentName={mainAgent.id}
              sessionKey={sessionKey}
              transformUserMessage={transformUserMessage}
              onToolComplete={handleToolComplete}
              onChatStarted={handleChatStarted}
              presenceSurface="site-assist"
            >
              <PendingPromptBridge onSent={handlePromptSentAndAssign} />
              <AssistThread
                onNoChat={handleNoChat}
                squeezed
                scrollToBottomSignal={promptSentSignal}
                agentName={mainAgent.id}
                placeholder={def.panel?.placeholder ?? "Ask about this page…"}
                hiddenSystemNotices={HIDDEN_NOTICES}
                onScrolledChange={setScrolled}
                welcomeMessage={<AssistChatIntro agentLabel={mainAgent.name ?? mainAgent.id} />}
              />
            </AgentRuntimeProvider>
          </ChatModelProvider>
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Connecting…
          </div>
        )}
      </div>
    </>
  );

  if (isMobile) {
    return (
      <Drawer open onOpenChange={(next) => { if (!next) close(); }} shouldScaleBackground={false}>
        {/* Not clipped: a clip at the sheet's round corners turns its text grey on Windows, and nothing reaches them. */}
        <DrawerContent height="full" data-site-assist-panel data-site-assist-sheet className="bg-card" aria-describedby={undefined}>
          <DrawerTitle className="sr-only">{def.title}</DrawerTitle>
          {content}
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <aside
      // z-40: above page content (z-10) and the header (z-30), but BELOW every
      // full-screen modal -- dialogs (z-50), the model picker (z-[70]), the
      // settings rule editors (z-[200]/z-[210]) and the reconnecting overlay
      // (GatewayModal, top of the stack) all sit over the chat. The only
      // chrome above the chat is the topbar usage dropdowns (z-[600], they
      // can't coexist with a modal). Stacking policy reversed 2026-06-14 per
      // operator: modals take precedence over the assistant panel.
      // No entrance animation: the frame is put in place and the chat loads
      // inside it. Sliding or fading it in only drew attention to the fact
      // that the transcript was not there yet.
      className={`fixed z-40 flex flex-col bg-card right-0 bottom-0 border-l border-border ${presentation === "overlay" ? "shadow-2xl" : ""}`}
      style={{ width: widthPx, top }}
      data-site-assist-panel
    >
      {/* Drag handle: the panel's left border, draggable left/right. The
          chosen width persists (player-one.siteAssist.v1). */}
      <div
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerUp}
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-20 hover:bg-primary/25 active:bg-primary/40 transition-colors touch-none"
        title="Drag to resize"
      />
      {content}
    </aside>
  );
}
