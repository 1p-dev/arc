/**
 * The shell galleries' chat (private-repo/1p/plans/ui-shell/, Phase 4): the fixture thread, the assistant-ui external store that
 * feeds it to the real `Thread`, and the stand-in for the chat's floating controls. Shared by
 * `gallery-shell-phone.tsx` (the phone's thread and its bands, DECISIONS 97) and `gallery-shell.tsx` (`?page=chat`, the
 * desktop chat beside the real sidebar), so both galleries show the same conversation. Nothing here ships; it sits
 * outside the app's entry graph.
 *
 * The thread is a pottery studio's timetable: `long` is taller than any screen and ends on a long reply with a long
 * footer, `short` is one exchange that fits. Every message carries transcript seqs and an entry locator, so each one
 * has its real actions menu (fork, rewind, delete, link), and every reply carries its model, usage and accounting, so
 * each footer reads as it does live.
 *
 * The chat controls are a copy of `ChatHeaderControls`' floating panel (its classes and its three triggers), because
 * the real one reads the session, project and folder stores; copied, so it can drift. The thread measures nothing of
 * it but its box, which is the same.
 */
/* eslint-disable react-refresh/only-export-components */
import { useState, type ReactNode } from "react";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { FolderOpen, Info, MoreVertical } from "lucide-react";
import { Button } from "../src/components/ui/button";
import { SEGMENT_ICON_STROKE, ShellTouchReach } from "../src/components/shell/corner-segments";
import { AudioRecordingProvider } from "../src/contexts/AudioRecordingContext";

/** The replies' model unless a gallery names another (`?model=`). */
const DEFAULT_MODEL = "anthropic/claude-opus-4-6";
const USAGE = {
  input: 1180,
  output: 227,
  cacheRead: 52_400,
  cacheWrite: 820,
  calls: 6,
  last: { input: 210, output: 61, cacheRead: 10_200, cacheWrite: 140 },
};
const ACCOUNTING = { version: 1 as const, epoch: 1, sinceCompaction: { input: 9_400, output: 3_120, cacheRead: 402_000, cacheWrite: 6_100 } };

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

export interface GalleryThreadOptions {
  /** The replies' model as `<provider>/<id>`, for a footer with a long name. */
  model?: string | null;
  /** `"old"`: every message three days old at 9:41, so a footer's time carries its date ("9:41 AM (Oct 9)"). */
  when?: string | null;
}

export interface GalleryThreads {
  long: ThreadMessageLike[];
  short: ThreadMessageLike[];
}

/** Both threads, each message five minutes old at load (every footer reads "5m ago"), or three days old with `when`. */
export function createGalleryThreads({ model, when }: GalleryThreadOptions = {}): GalleryThreads {
  const replyModel = model || DEFAULT_MODEL;
  const at = when === "old"
    ? (() => {
        const date = new Date(Date.now() - 3 * 86_400_000);
        date.setHours(9, 41, 0, 0);
        return date;
      })()
    : new Date(Date.now() - 5 * 60_000);
  let seq = 0;
  /** Transcript seqs and an entry locator, so each message carries its real actions menu (fork, rewind, delete, link). */
  const transcript = (id: string) => {
    seq += 1;
    return { transcriptSeqs: [seq], entryLocators: [{ entryId: `entry-${id}`, turnNo: seq }] };
  };
  const user = (id: string, text: string): ThreadMessageLike => ({
    id,
    role: "user",
    content: [{ type: "text", text }],
    createdAt: at,
    metadata: { custom: transcript(id) },
  });
  const reply = (id: string, text: string, stepCount: number): ThreadMessageLike => ({
    id,
    role: "assistant",
    content: [...steps(id, stepCount), { type: "text", text }],
    createdAt: at,
    status: { type: "complete", reason: "stop" },
    metadata: {
      custom: { model: replyModel, provider: replyModel.split("/")[0], usage: USAGE, usageAccounting: ACCOUNTING, ...transcript(id) },
    },
  });
  const long = [
    user("u1", "What's on at the pottery studio next week?"),
    reply("a1", TIMETABLE, 8),
    user("u2", "Is the Wednesday one good for a complete beginner?"),
    reply("a2", "Yes. The taster is written for people who have never sat at a wheel: Tamsin starts with centring, and most people bring home two small bowls. The glazing evening is the one that needs fired pieces already.", 2),
    user("u3", "Great. What should I know before I go?"),
    reply("a3", LONG_REPLY, 8),
  ];
  const short = [
    user("u1", "Is the studio open on Thursday?"),
    reply("a1", "No, the shop is closed on Thursday 16 October for kiln maintenance. It opens again on Friday at 17:00.", 3),
  ];
  return { long, short };
}

/**
 * The thread's runtime: an assistant-ui external store over the fixture messages, where a sent message is appended
 * and nothing answers, and AgentRuntimeProvider's own provider around the composer's recorder.
 */
export function GalleryChat({ messages: initial, children }: { messages: ThreadMessageLike[]; children: ReactNode }) {
  const [messages, setMessages] = useState<ThreadMessageLike[]>(initial);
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

/** ChatHeaderControls' FLOATING_REACH: 9px above and below the 26px circle, half the 4px gap to each side. */
const FLOATING_REACH = "-bottom-[9px] -left-0.5 -right-0.5 -top-[9px]";

/**
 * A copy of ChatHeaderControls' floating panel: its classes and its three triggers as a chat with a workspace has
 * them (files, information, actions; the files trigger opens a Files tab beside the chat, private-repo/1p/plans/panels/), each with
 * its finger's reach.
 */
export function ControlsStandIn() {
  const triggerClass =
    "relative h-[26px] w-[26px] rounded-full [corner-shape:round] text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";
  return (
    <div data-testid="chat-header-controls" className="shell-float pointer-events-auto flex items-center gap-1 px-1">
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Open files" title="Files">
        <FolderOpen className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} />
        <ShellTouchReach className={FLOATING_REACH} />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat information">
        <Info className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} />
        <ShellTouchReach className={FLOATING_REACH} />
      </Button>
      <Button type="button" variant="ghost" size="icon" className={triggerClass} aria-label="Chat actions">
        <MoreVertical className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} />
        <ShellTouchReach className={FLOATING_REACH} />
      </Button>
    </div>
  );
}
