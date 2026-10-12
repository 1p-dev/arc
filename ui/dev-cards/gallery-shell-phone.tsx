/**
 * The shell-phone gallery (planning/ui-cards/lanes/shell-phone.md, DECISIONS 97): the real chat thread (`Thread.tsx`:
 * its scroll viewport, the floating chat controls' slot, the reply footers, the "Start of reply" and jump pills and
 * the composer) inside a stand-in for the app shell around it (`Layout.tsx`'s top bar, its `<main>` padding with the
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
 *
 * The composer is the real one: type into it (a focused field is the keyboard open, so the shell drops the tab bar, as
 * Layout.tsx does) and shrink the window by the keyboard's height to emulate a phone with its keyboard up.
 *
 * The chat controls are a copy of `ChatHeaderControls`' panel (its classes and its three triggers), because the real
 * one reads the session, project and folder stores; copied, so it can drift. The thread measures nothing of it but its
 * box, which is the same.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { Info, MoreVertical, PanelRight } from "lucide-react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { Button } from "../src/components/ui/button";
import { useIsMobile } from "../src/hooks/use-mobile";
import { useKeyboardOpen } from "../src/hooks/use-keyboard-open";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { AudioRecordingProvider } from "../src/contexts/AudioRecordingContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const threadKind = params.get("thread") === "short" ? "short" : "long";
const withControls = params.get("controls") !== "0";
document.documentElement.classList.toggle("dark", theme === "dark");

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
  const triggerClass = "h-9 w-9 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground md:h-8 md:w-8";
  return (
    <div
      data-testid="chat-header-controls"
      className="pointer-events-auto flex items-center rounded-xl border border-border/70 bg-background/90 p-1 shadow-sm backdrop-blur-sm"
    >
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Open preview panel">
        <PanelRight className="h-4 w-4" />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat information">
        <Info className="h-4 w-4" />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat actions">
        <MoreVertical className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** Layout.tsx's frame: the top bar, `<main>` with the tab bar's room on a phone (none while the keyboard is open). */
function Shell({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  const keyboardOpen = useKeyboardOpen();
  const showBar = isMobile && !keyboardOpen;
  return (
    <div className="flex flex-col bg-background text-foreground" style={{ height: "100dvh" }}>
      {/* Inline styles for the stand-ins: dev-cards is outside tailwind's content globs, so only classes the app uses exist. */}
      <header
        className="relative z-30 shrink-0 border-b border-border shadow-sm"
        style={{ height: "var(--topbar-height)", display: "flex", alignItems: "center", padding: "0 16px", fontWeight: 600, fontSize: 14 }}
      >
        Easy
      </header>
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
