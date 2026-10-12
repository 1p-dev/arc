/**
 * The shell-phone gallery (planning/ui-cards/lanes/shell-phone.md, DECISIONS 97): the real chat thread (`Thread.tsx`:
 * its scroll viewport, the floating chat controls' slot, the reply footers, the "Start of reply" and jump pills and
 * the composer) inside a stand-in for the app shell around it (`Layout.tsx`'s phone lane, its `<main>` padding with the
 * bottom tab bar on a phone, and `pages/Index.tsx`'s page wash), fed by an assistant-ui external store. Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-shell-phone.html`. `ui/e2e/mobile-thread-bands.spec.ts` drives it.
 *
 * Query parameters:
 * - `thread=long|short`: a thread taller than any phone, ending on a long reply with a long footer (the default), or
 *   one exchange that fits.
 * - `theme=dark`.
 * - `controls=0`: no chat controls (a chat with no session key, the Bootstrap gate).
 * - `model=<provider/id>`: the replies' model (default `anthropic/claude-opus-4-6`), for a footer with a long name.
 * - `when=old`: every message three days old, so a footer's time carries its date ("9:41 AM (Oct 9)") and leaves the
 *   model and usage a narrower line.
 * - `rounds=<n>`: how many round widgets the lane's corner stand-in shows before its bell and chevron (default 2, a
 *   phone's provider status and resources), so a corner wide enough to reach the chat controls can be set up.
 * - `drawer=1`: the real phone drawer in place of the sidebar icon's stand-in, as Layout.tsx mounts it: the icon is
 *   `SidebarToggle`, the drawer's trigger, and `MobileSidebarDrawer` brings its left-edge swipe region and the real
 *   sidebar, read from the shell gallery's stand-in gateway (gallery-shell-gateway.ts). The gateway and the providers
 *   the sidebar reads are scoped to the drawer, so the thread keeps its own. Lane shell-swipe swipes it open and shut.
 * - `app=installed`: `<html>` carries the installed app's class (lib/installed-app.ts, as main.tsx sets it), so
 *   index.css makes `#root` the fixed page it is in the installed app (#873).
 *
 * The composer is the real one: type into it (a focused field is the keyboard open, so the shell drops the tab bar, as
 * Layout.tsx does) and shrink the window by the keyboard's height to emulate a phone with its keyboard up.
 *
 * The chat controls are a copy of `ChatHeaderControls`' panel (its classes and its three triggers), because the real
 * one reads the session, project and folder stores; copied, so it can drift. The thread measures nothing of it but its
 * box, which is the same.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { Activity, Bell, ChevronDown, Info, MoreVertical, PanelLeft, PanelRight } from "lucide-react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { Button } from "../src/components/ui/button";
import { useIsMobile } from "../src/hooks/use-mobile";
import { useKeyboardOpen } from "../src/hooks/use-keyboard-open";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_PX } from "../src/components/shell/usePhoneShellRow";
import { PhoneLaneSlotContext, usePhoneLaneCornerLean } from "../src/components/shell/phone-lane";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { AudioRecordingProvider } from "../src/contexts/AudioRecordingContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import MobileSidebarDrawer from "../src/components/mobile/MobileSidebarDrawer";
import { SidebarToggle } from "../src/components/sidebar/SidebarToggle";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { INSTALLED_APP_CLASS } from "../src/lib/installed-app";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const threadKind = params.get("thread") === "short" ? "short" : "long";
const withControls = params.get("controls") !== "0";
const ROUNDS = Math.max(0, Math.min(6, Number(params.get("rounds") ?? 2) || 0));
const withDrawer = params.get("drawer") === "1";
document.documentElement.classList.toggle("dark", theme === "dark");
document.documentElement.classList.toggle(INSTALLED_APP_CLASS, params.get("app") === "installed");

/** Five minutes ago at load, so every footer reads "5m ago" in every shot; or, with `when=old`, 9:41 three days ago. */
const AT = params.get("when") === "old"
  ? (() => {
      const at = new Date(Date.now() - 3 * 86_400_000);
      at.setHours(9, 41, 0, 0);
      return at;
    })()
  : new Date(Date.now() - 5 * 60_000);

/** `?model=` names another model, as a footer with a long model name needs. */
const MODEL = params.get("model") ?? "anthropic/claude-opus-4-6";
const USAGE = {
  input: 1180,
  output: 227,
  cacheRead: 52_400,
  cacheWrite: 820,
  calls: 6,
  last: { input: 210, output: 61, cacheRead: 10_200, cacheWrite: 140 },
};
const ACCOUNTING = { version: 1 as const, epoch: 1, sinceCompaction: { input: 9_400, output: 3_120, cacheRead: 402_000, cacheWrite: 6_100 } };

function steps(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    type: "tool-call" as const,
    toolCallId: `${prefix}-${i}`,
    toolName: i % 2 === 0 ? "web_search" : "web_fetch",
    args: i % 2 === 0 ? { query: `pottery studio timetable ${i}` } : { url: `https://example.com/page-${i}` },
    argsText: "{}",
    result: "ok",
  }));
}

let seq = 0;
/** Transcript seqs and an entry locator, so each message carries its real actions menu (fork, rewind, delete, link). */
function transcript(id: string) {
  seq += 1;
  return { transcriptSeqs: [seq], entryLocators: [{ entryId: `entry-${id}`, turnNo: seq }] };
}

function user(id: string, text: string): ThreadMessageLike {
  return { id, role: "user", content: [{ type: "text", text }], createdAt: AT, metadata: { custom: transcript(id) } };
}

function reply(id: string, text: string, stepCount: number): ThreadMessageLike {
  return {
    id,
    role: "assistant",
    content: [...steps(id, stepCount), { type: "text", text }],
    createdAt: AT,
    status: { type: "complete", reason: "stop" },
    metadata: { custom: { model: MODEL, provider: MODEL.split("/")[0], usage: USAGE, usageAccounting: ACCOUNTING, ...transcript(id) } },
  };
}

const SLOTS = [
  ["Mon 13 Oct", "18:00 to 19:30", "Pottery wheel taster", "90 minutes with Tamsin"],
  ["Tue 14 Oct", null, "Fully booked", null],
  ["Wed 15 Oct", "18:00 to 19:30", "Pottery wheel taster", "90 minutes with Tamsin"],
  ["Thu 16 Oct", null, "Shop closed for kiln maintenance", null],
  ["Fri 17 Oct", "17:00 to 18:30", "Pottery wheel taster", "90 minutes with Tamsin"],
  ["Fri 17 Oct", "18:30 to 20:00", "Glazing evening", "Two hours, bring your fired pieces"],
] as const;

const TIMETABLE = [
  "### Pottery wheel taster",
  "",
  "Here is what the studio has next week. Every taster is 90 minutes on the wheel with Tamsin, clay and firing included.",
  "",
  ...SLOTS.flatMap(([day, time, title, sub]) => [`**${day}**${time ? ` · ${time}` : ""}`, "", `${title}${sub ? `: ${sub}` : ""}`, ""]),
  "The Wednesday slot has the most room left. Shall I hold a place for you?",
].join("\n");

const LONG_REPLY = [
  "### Before you start",
  "",
  "1. Wear something you do not mind getting clay on; aprons are provided but the wheel throws slip further than you expect.",
  "2. Short nails help. Long nails catch the clay as it turns and leave grooves in the wall of the pot.",
  "3. Arrive ten minutes early so Tamsin can show you the wheel's pedal and the wedging table before the class starts.",
  "",
  "### What you take home",
  "",
  "Your pieces are trimmed, bisque fired and glazed by the studio over the following two weeks. You choose the glaze at the end of the session from the sample wall, and the studio texts you when the kiln is unloaded.",
  "",
  "### Cost and booking",
  "",
  "A taster is £38, payable when you book. Cancelling more than 48 hours ahead refunds in full; inside that, the studio offers another date instead.",
  "",
  "If you would like, I can book the Wednesday slot now and add it to your calendar with a reminder the day before.",
].join("\n");

const LONG: ThreadMessageLike[] = [
  user("u1", "What's on at the pottery studio next week?"),
  reply("a1", TIMETABLE, 8),
  user("u2", "Is the Wednesday one good for a complete beginner?"),
  reply("a2", "Yes. The taster is written for people who have never sat at a wheel: Tamsin starts with centring, and most people bring home two small bowls. The glazing evening is the one that needs fired pieces already.", 2),
  user("u3", "Great. What should I know before I go?"),
  reply("a3", LONG_REPLY, 8),
];

const SHORT: ThreadMessageLike[] = [
  user("u1", "Is the studio open on Thursday?"),
  reply("a1", "No, the shop is closed on Thursday 16 October for kiln maintenance. It opens again on Friday at 17:00.", 3),
];

function Chat({ children }: { children: ReactNode }) {
  const [messages, setMessages] = useState<ThreadMessageLike[]>(threadKind === "short" ? SHORT : LONG);
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: false,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async (message) => {
      setMessages((current) => [...current, { ...message, id: `u${current.length + 1}`, createdAt: new Date() } as ThreadMessageLike]);
    },
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {/* AgentRuntimeProvider's own provider, around the composer's recorder. */}
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

/** A copy of ChatHeaderControls' panel: its classes and its three triggers (preview, information, more). */
function ControlsStandIn() {
  const triggerClass =
    "relative h-[26px] w-[26px] rounded-full [corner-shape:round] text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";
  return (
    <div data-testid="chat-header-controls" className="shell-float pointer-events-auto flex items-center gap-1 px-1">
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Open preview panel">
        <PanelRight className="h-4 w-4" strokeWidth={1.75} />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat information">
        <Info className="h-4 w-4" strokeWidth={1.75} />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat actions">
        <MoreVertical className="h-4 w-4" strokeWidth={1.75} />
      </Button>
    </div>
  );
}

/**
 * The lane's status corner (ShellCorner on a phone): `rounds` round widgets, the bell and the chevron, giving way to
 * the chat controls through the real hook (usePhoneLaneCornerLean), so it keeps only the bell and the chevron where
 * its full set would reach them (planning/ui-shell, B48). Drawn, not live: the real one reads the gateway.
 */
function CornerStandIn() {
  const rootRef = useRef<HTMLDivElement>(null);
  const keys = Array.from({ length: ROUNDS }, (_, i) => `round-${i}`);
  const lean = usePhoneLaneCornerLean(rootRef, keys.join(" "));
  const round = "shell-float flex h-8 w-8 shrink-0 items-center justify-center text-muted-foreground";
  return (
    <div
      ref={rootRef}
      data-shell-corner-root
      data-shell-corner-lean={lean ? "" : undefined}
      className="pointer-events-auto flex items-center gap-2"
    >
      {lean ? null : keys.map((key) => (
        <span key={key} data-corner-round className={round}>
          <Activity className="h-4 w-4" strokeWidth={1.75} />
        </span>
      ))}
      <span data-corner-bell className={round}>
        <Bell className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <span data-corner-chevron className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground">
        <ChevronDown className="h-4 w-4" strokeWidth={1.75} />
      </span>
    </div>
  );
}

const drawerGateway = createShellGateway();
const drawerQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The stand-in gateway and the providers the sidebar reads (the shell gallery's stack), around the drawer only. */
function DrawerScope({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(drawerGateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <GatewayContext.Provider value={drawerGateway}>
      <QueryClientProvider client={drawerQueryClient}>
        <SiteAssistProvider>
          <SiteSettingsProvider>
            <OperatorIdentityProvider>
              <ProjectProvider>
                <SessionProvider>
                  <TrashActionProvider>
                    <HeaderSearchProvider>
                      <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
                    </HeaderSearchProvider>
                  </TrashActionProvider>
                </SessionProvider>
              </ProjectProvider>
            </OperatorIdentityProvider>
          </SiteSettingsProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

/** `?drawer=1`: Layout.tsx's phone drawer, its trigger at the sidebar icon's place, its edge region and its sidebar. */
function PhoneDrawer() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DrawerScope>
      <div data-sidebar-toggle-holder className="absolute left-3 top-2.5 z-50">
        <SidebarToggle ref={trigger} drawer={{ open, onOpen: () => setOpen(true) }} />
      </div>
      <MobileSidebarDrawer open={open} onOpenChange={setOpen} triggerRef={trigger} />
    </DrawerScope>
  );
}

/**
 * Layout.tsx's frame on a phone: no top bar (planning/ui-shell, B1 as overturned), the floating row's lane with the
 * sidebar icon at the left, the corner at the right and, between them, the slot the chat's controls stand in (B48);
 * the page column starting below the lane; and `<main>` with the tab bar's room (none while the keyboard is open).
 */
function Shell({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  const keyboardOpen = useKeyboardOpen();
  const showBar = isMobile && !keyboardOpen;
  const [laneSlot, setLaneSlot] = useState<HTMLDivElement | null>(null);
  return (
    <PhoneLaneSlotContext.Provider value={isMobile ? laneSlot : null}>
    <div
      className="relative flex flex-col bg-background text-foreground"
      style={{ height: "100dvh", paddingTop: isMobile ? SHELL_PHONE_ROW_PX : undefined }}
    >
      {isMobile ? (
        <>
          {withDrawer ? (
            <PhoneDrawer />
          ) : (
            <span data-sidebar-toggle-holder className="shell-float absolute left-3 top-2.5 z-50 flex w-8 items-center justify-center text-muted-foreground">
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
            </span>
          )}
          <div
            ref={setLaneSlot}
            data-shell-phone-lane-slot
            className="pointer-events-none absolute top-2.5 z-50 flex h-8 items-center"
            style={{ left: SHELL_PHONE_ROW_CLEAR_PX }}
          />
          <div className="pointer-events-none absolute right-3 top-2.5 z-30">
            <CornerStandIn />
          </div>
        </>
      ) : null}
      {/* Inline styles for the stand-ins: dev-cards is outside tailwind's content globs, so only classes the app uses exist. */}
      <main
        className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{ paddingBottom: !isMobile ? undefined : keyboardOpen ? "0px" : "calc(env(safe-area-inset-bottom) + 64px)" }}
      >
        <div className="page-backdrop flex h-full w-full flex-col bg-background">{children}</div>
      </main>
      {showBar ? (
        <nav
          aria-label="Tabs"
          className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background text-xs text-muted-foreground"
          style={{ height: 64, display: "flex", alignItems: "center", justifyContent: "space-around" }}
        >
          <span>Chat</span>
          <span>Home</span>
          <span>Automation</span>
          <span>Admin</span>
        </nav>
      ) : null}
    </div>
    </PhoneLaneSlotContext.Provider>
  );
}

const noop = () => {};
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  const isMobile = useIsMobile();
  const controls = useMemo(() => (withControls ? <ControlsStandIn /> : undefined), []);
  return (
    <QueryClientProvider client={queryClient}>
    <VoiceSettingsProvider>
    <TooltipProvider>
    <MemoryRouter>
      {/* The composer reads the session (useStartAgentChat), which reads the project scope: the real providers, over a
          gateway that never connects. */}
      <ProjectProvider>
        <SessionProvider>
          <ChatModelProvider agentId="main">
          <Shell>
            <Chat>
              {/* ChatArtifactWorkspace's two mounts: `compact` on a phone, the plain desktop thread otherwise. */}
              <Thread
                compact={isMobile}
                topLeft={controls}
                placeholder="Write to Mai..."
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </Chat>
          </Shell>
          </ChatModelProvider>
        </SessionProvider>
      </ProjectProvider>
    </MemoryRouter>
    </TooltipProvider>
    </VoiceSettingsProvider>
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
