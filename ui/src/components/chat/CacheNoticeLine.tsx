import { useAuiState } from "@assistant-ui/store";
import { Clock, Sparkles } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CompactLayoutContext, OutboardAvatarsContext } from "@/components/assistant-ui/thread/contexts";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import { useReduce } from "@/components/ui-cards/components/motion";
import { loadPastCompactions } from "@/components/chat-settings/compaction/compaction-history";
import { readCompaction } from "@/components/chat-settings/compaction/compaction-read";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { useGateway } from "@/gateway/hooks";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { cacheNoticeAt, nextCacheNoticeChangeMs, simpleTime, type CacheLifetimeInput, type CacheNotice } from "@/lib/cache-notice";
import { cn } from "@/lib/utils";

/** Chat settings at this chat's "While idle" compaction setting (`?settings=compaction/settings/idle`). */
export const IDLE_SETTING_ADDRESS = "compaction/settings/idle";

/** Frank's words for the line at zero (26 Nov 2026 22:48, via the Arc lead), exactly. */
export const QUIET_WORDS = "This chat has gone quiet, so your next message will take a little longer and cost more. A new chat is cheaper.";
export const TIDIED_WORDS = "This chat was tidied up while you were away, so your next message is quick and cheap.";
export const countdownWords = (time: string) => `This chat goes quiet in ${time}: after that your next message takes a little longer and costs more.`;

type CacheFacts = {
  lifetime: CacheLifetimeInput;
  lastRequestStartedAt: number | null;
  lastRequestPromptTokens: number | null;
  idleCompactedAt: number | null;
};

/** A new chat with this chat's agent: `/chat` for the default agent, else `/chat/<agentId>` (web-ui-pages). */
export function newChatPathFor(sessionKey: string): string {
  const agentId = sessionKey.split(":")[1] ?? "";
  return !agentId || agentId === "main" ? "/chat" : `/chat/${encodeURIComponent(agentId)}`;
}

/**
 * The line at the end of a web chat about its prompt cache (A-1126-39, `lib/cache-notice.ts` has the rule): a
 * countdown to when the chat goes quiet, then a line suggesting a new chat, or, once the idle timer compacted the chat,
 * a line saying it was tidied up. The countdown and the quiet line are for a large chat only (200k prompt tokens on its
 * last request, `CACHE_NOTICE_MIN_PROMPT_TOKENS`); the tidied line shows whatever the size. It is the page's own: never in the transcript, never sent to the agent. It goes while
 * the person types and comes back when the box is empty again, and never shows while a reply runs. "Change this" opens
 * Chat settings at the chat's idle compaction setting.
 *
 * It reads the chat's compaction settings (`sessions.compaction.get`: the cache's lifetime on the last request's route
 * when that request started and how large it was, and the idle timer's last check), and the past compactions when the timer's own
 * memory of a check is gone (after a gateway restart). It reads again when a reply ends, when a compaction ends, and
 * when the person comes back to the page.
 */
export function CacheNoticeLine({ sessionKey }: { sessionKey: string }) {
  const gateway = useGateway();
  const running = useAuiState((s) => s.thread.isRunning);
  const typing = useAuiState((s) => s.composer.text.length > 0);
  const settings = useChatSettingsRoute({ sessionKey, readOnly: false });
  const [facts, setFacts] = useState<CacheFacts | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  const reads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const read = await readCompaction(gateway, sessionKey);
      let idleCompactedAt = read.idle.lastCheck?.outcome === "compacted" ? read.idle.lastCheck.at : null;
      if (idleCompactedAt === null && read.idle.lastRequestStartedAt !== null) {
        // The timer remembers its checks only since the gateway started: the past compactions say it after a restart.
        const newestIdle = (await loadPastCompactions(gateway, sessionKey).catch(() => [])).find((row) => row.startedBy === "idle");
        const madeAt = newestIdle?.createdAt ? Date.parse(newestIdle.createdAt) : Number.NaN;
        if (Number.isFinite(madeAt)) idleCompactedAt = madeAt;
      }
      if (!alive.current || mine !== reads.current) return;
      setFacts({
        lifetime: read.idle.cacheLifetime,
        lastRequestStartedAt: read.idle.lastRequestStartedAt,
        lastRequestPromptTokens: read.idle.lastRequestPromptTokens, // secret-scan-ok -- token count
        idleCompactedAt,
      });
      setNow(Date.now());
    } catch {
      // Nothing to say without the facts: the line stays as it was.
    }
  }, [gateway, sessionKey]);

  useEffect(() => {
    alive.current = true;
    setFacts(null);
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  // A reply that ends is a new last request.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) void load();
    wasRunning.current = running;
  }, [running, load]);

  // The person coming back after a while: the timer may have compacted the chat meanwhile.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [load]);

  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (event.type !== "chat.compaction.end") return;
        if (event.entityId !== sessionKey && event.payload?.sessionKey !== sessionKey) return;
        void load();
      },
      [load, sessionKey],
    ),
  );

  // Wake when the line next changes: the countdown's start, each minute, each second in the last two, zero.
  useEffect(() => {
    if (!facts) return;
    const wait = nextCacheNoticeChangeMs({ now, ...facts });
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(250, wait));
    return () => clearTimeout(timer);
  }, [facts, now]);

  const notice = facts ? cacheNoticeAt({ now, ...facts }) : null;
  // The room is measured as it opens: on a page still loading its web font the line would be measured in the
  // fallback's face and then jump to its real height, so it waits for the face it is drawn in.
  const fontsReady = useFontsReady();
  // The line keeps its room while the person types and only fades, so nothing above or below it moves under the
  // keys (ui-motion, "Reserve the tallest state"); it opens and closes its room when it comes and goes otherwise.
  const open = fontsReady && notice !== null && !running;
  const shown = open && !typing;
  // What it said last, so a closing line fades out with its words rather than empty.
  const last = useRef<Exclude<CacheNotice, null>>(null);
  if (notice) last.current = notice;
  const drawn = notice ?? last.current;
  // Each time the room opens the line arrives again (its fade and rise), not only the first time.
  const arrivals = useRef(0);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) arrivals.current += 1;
  wasOpen.current = open;
  const { box, inner, collapsed } = useHeightReveal(open, CACHE_NOTICE_REVEAL_S);
  return (
    <div ref={box} data-cache-notice-room="" className={cn("overflow-y-clip", collapsed && "invisible")} aria-hidden={collapsed || undefined}>
      <div ref={inner} className="pt-4">
        {drawn ? <NoticeBody key={arrivals.current} notice={drawn} shown={shown} sessionKey={sessionKey} settings={settings} /> : null}
      </div>
    </div>
  );
}

/**
 * True once the face the line is drawn in has loaded. A web font loads only when text first asks for it, so the
 * document's fonts can read "loaded" before it has even started; this asks for the body's own face and waits for it.
 * At once where the browser has no font loading API (tests).
 */
function useFontsReady(): boolean {
  const [ready, setReady] = useState(() => {
    if (typeof document === "undefined" || !document.fonts) return true;
    try {
      return document.fonts.check(bodyFace());
    } catch {
      return true; // A face the API cannot read: nothing to wait for.
    }
  });
  useEffect(() => {
    if (ready) return;
    let live = true;
    const done = () => {
      if (live) setReady(true);
    };
    try {
      document.fonts.load(bodyFace()).then(done, done);
    } catch {
      done();
    }
    return () => {
      live = false;
    };
  }, [ready]);
  return ready;
}

/** The body's face at the line's size, as the font loading API takes it ("400 14px Inter, sans-serif"). */
function bodyFace(): string {
  const style = getComputedStyle(document.body);
  return `${style.fontWeight || "400"} 14px ${style.fontFamily || "sans-serif"}`;
}

/** The room's open and close: a row reveal (ui-motion, 200 to 250 ms, no bounce). */
const CACHE_NOTICE_REVEAL_S = 0.22;

function NoticeBody({
  notice,
  shown,
  sessionKey,
  settings,
}: {
  notice: Exclude<CacheNotice, null>;
  shown: boolean;
  sessionKey: string;
  settings: ReturnType<typeof useChatSettingsRoute>;
}) {
  const reduce = useReduce();
  // Where the thread draws avatars in a column beside the messages, the line's mark sits in that column (Frank, 26 Nov
  // 2026 23:48: "not at the start of the line, in the avatar column"), so its words stay on the messages' edge. Where
  // there is no column (a phone, the narrow chat beside the tabs) the line wears an accent edge instead.
  const outboard = useContext(OutboardAvatarsContext);
  const squeezed = useContext(CompactLayoutContext);
  const gutter = outboard && !squeezed;
  const words = notice.kind === "tidied" ? TIDIED_WORDS : notice.kind === "quiet" ? QUIET_WORDS : countdownWords(simpleTime(notice.remainingMs));
  const Icon = notice.kind === "tidied" ? Sparkles : Clock;
  const linkClass = "underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm";
  const away = shown ? undefined : -1;
  return (
    <p
      data-cache-notice={shown ? notice.kind : undefined}
      data-cache-notice-hidden={shown ? undefined : notice.kind}
      aria-hidden={shown ? undefined : true}
      className={cn(
        "relative text-sm leading-6 text-muted-foreground transition-opacity",
        // In: a fade and an 8 px rise, 200 ms, ease-out; back after typing: a fade. Out: a quieter fade, 120 ms, ease-in.
        "animate-in fade-in-0 duration-200 ease-out",
        !reduce && "slide-in-from-bottom-2",
        shown ? "opacity-100" : "pointer-events-none opacity-0 duration-[120ms] ease-in",
        gutter ? "border-l-2 border-info pl-3 md:border-l-0 md:pl-0" : "border-l-2 border-info pl-3",
      )}
    >
      {gutter ? (
        <span data-cache-notice-icon="gutter" aria-hidden="true" className="absolute -left-11 top-0 hidden h-6 w-8 items-center justify-center md:flex">
          <Icon className="size-4 text-info" strokeWidth={2} />
        </span>
      ) : null}
      {/* A change of state (the countdown to quiet) crossfades its words, 150 ms. */}
      <span key={notice.kind} className="animate-in fade-in-0 duration-150">
        {words}
      </span>{" "}
      {notice.kind === "quiet" ? (
        <>
          <Link to={newChatPathFor(sessionKey)} className={linkClass} tabIndex={away}>
            New chat
          </Link>
          {" · "}
        </>
      ) : null}
      {settings.available ? (
        <Link to={settings.linkTo(IDLE_SETTING_ADDRESS)} state={settings.linkState} className={linkClass} tabIndex={away}>
          Change this
        </Link>
      ) : null}
    </p>
  );
}
