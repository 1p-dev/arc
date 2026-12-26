import { useAuiState } from "@assistant-ui/store";
import { Clock, Sparkles } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CompactLayoutContext, OutboardAvatarsContext } from "@/components/assistant-ui/thread/contexts";
import { useHeightReveal } from "@/components/ui-cards/components/reveal";
import { useReduce } from "@/components/ui-cards/components/motion";
import { readCompaction } from "@/components/chat-settings/compaction/compaction-read";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { useGateway } from "@/gateway/hooks";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useChatPresenceSurface } from "@/components/assistant-ui/AgentRuntimeProvider";
import { cacheNoticeAt, nextCacheNoticeChangeMs, simpleTime, type CacheLifetimeInput, type CacheNotice } from "@/lib/cache-notice";
import { cn } from "@/lib/utils";
import { useNewestIdleCompaction } from "./useNewestIdleCompaction";

/** Chat settings at this chat's "While idle" compaction setting (`?settings=compaction/settings/idle`). */
export const IDLE_SETTING_ADDRESS = "compaction/settings/idle";

/** Where idle summarising is at work (Frank, 27 Nov 2026 00:38-00:40, via the Arc lead): before the check, and after it. */
export const summarisingWords = (time: string) => `In ${time}, earlier messages will be summarised to keep this chat quick and cheap.`;
export const SUMMARISED_WORDS = "Earlier messages were summarised while you were away, so your next reply is quick and cheap.";
/** Where it is not: Frank's words for the line at zero (26 Nov 2026 22:48), exactly; the Help sidebar's leave out the new chat. */
export const QUIET_WORDS = "This chat has gone quiet, so your next message will take a little longer and cost more. A new chat is cheaper.";
export const QUIET_WORDS_IN_SIDEBAR = "This chat has gone quiet, so your next message will take a little longer and cost more.";
export const countdownWords = (time: string) => `This chat goes quiet in ${time}: after that your next message takes a little longer and costs more.`;

type CacheFacts = {
  lifetime: CacheLifetimeInput;
  lastRequestStartedAt: number | null;
  lastRequestPromptTokens: number | null;
  idleCompactedAt: number | null;
  idleAtWork: boolean;
  idleCheckAt: number | null;
};

/** After a reply, the idle timer arms its check as the turn is stored; a read that came first asks again this soon. */
const ARMING_REREAD_MS = 15_000;
const ARMING_REREADS = 3;

/** A new chat with this chat's agent: `/chat` for the default agent, else `/chat/<agentId>` (web-ui-pages). */
export function newChatPathFor(sessionKey: string): string {
  const agentId = sessionKey.split(":")[1] ?? "";
  return !agentId || agentId === "main" ? "/chat" : `/chat/${encodeURIComponent(agentId)}`;
}

/**
 * The line at the end of a web chat about its prompt cache (A-1126-39, A-1127-03; `lib/cache-notice.ts` has the rule).
 * Where idle summarising is at work and will run, a countdown to it, then a line saying earlier messages were
 * summarised. Where it is not, a countdown to when a large chat goes quiet, then a line suggesting a new chat. It is the
 * page's own: never in the transcript, never sent to the agent. It goes while the person types and comes back when the
 * box is empty again, and never shows while a reply runs. "Change this" opens Chat settings at the chat's idle
 * setting. In the Help sidebar the line has no links: the panel has no Chat settings of its own and a new chat would
 * leave the page (A-1127-03, "it opens new chat in another window").
 *
 * It reads the chat's compaction settings (`sessions.compaction.get`: the cache's lifetime on the last request's route
 * when that request started and how large it was, and the idle timer's last check), and the past compactions when the timer's own
 * memory of a check is gone (after a gateway restart). It reads the settings again when a reply ends, when a compaction
 * ends, when the person comes back to the page and when the connection comes back; the past compactions, a large list,
 * only on opening and after the two that can change them (`useNewestIdleCompaction`).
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
  const { read: readNewestIdleCompaction, forget: forgetPastCompactions } = useNewestIdleCompaction(gateway, sessionKey);

  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const read = await readCompaction(gateway, sessionKey);
      let idleCompactedAt = read.idle.lastCheck?.outcome === "compacted" ? read.idle.lastCheck.at : null;
      if (idleCompactedAt === null && read.idle.lastRequestStartedAt !== null) {
        // The timer remembers its checks only since the gateway started: the past compactions say it after a restart.
        idleCompactedAt = await readNewestIdleCompaction().catch(() => null);
      }
      if (!alive.current || mine !== reads.current) return;
      setFacts({
        lifetime: read.idle.cacheLifetime,
        lastRequestStartedAt: read.idle.lastRequestStartedAt,
        lastRequestPromptTokens: read.idle.lastRequestPromptTokens, // secret-scan-ok -- token count
        idleCompactedAt,
        idleAtWork: read.idle.applies,
        idleCheckAt: read.idle.nextCheckAt,
      });
      setNow(Date.now());
    } catch {
      // Nothing to say without the facts: the line stays as it was.
    }
  }, [gateway, readNewestIdleCompaction, sessionKey]);

  useEffect(() => {
    alive.current = true;
    setFacts(null);
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  // Idle at work with no check armed yet, just after a request: the timer may arm it a moment after the read.
  const rereads = useRef({ for: null as number | null, count: 0 });
  useEffect(() => {
    if (!facts?.idleAtWork || facts.idleCheckAt !== null || facts.lastRequestStartedAt === null) return;
    if (rereads.current.for !== facts.lastRequestStartedAt) rereads.current = { for: facts.lastRequestStartedAt, count: 0 };
    if (rereads.current.count >= ARMING_REREADS) return;
    rereads.current.count += 1;
    const timer = setTimeout(() => void load(), ARMING_REREAD_MS);
    return () => clearTimeout(timer);
  }, [facts, load]);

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
        forgetPastCompactions();
        void load();
      },
      [forgetPastCompactions, load, sessionKey],
    ),
  );

  // The connection coming back: the gateway may have restarted, and compacted the chat, while the page was away.
  useEffect(
    () =>
      gateway.onStatus?.((status) => {
        if (status !== "connected") return;
        forgetPastCompactions();
        void load();
      }),
    [forgetPastCompactions, gateway, load],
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

function wordsFor(notice: Exclude<CacheNotice, null>, inSidebar: boolean): string {
  switch (notice.kind) {
    case "summarising":
      return summarisingWords(simpleTime(notice.remainingMs));
    case "summarised":
      return SUMMARISED_WORDS;
    case "countdown":
      return countdownWords(simpleTime(notice.remainingMs));
    case "quiet":
      return inSidebar ? QUIET_WORDS_IN_SIDEBAR : QUIET_WORDS;
  }
}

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
  const inSidebar = useChatPresenceSurface() === "site-assist";
  const words = wordsFor(notice, inSidebar);
  const Icon = notice.kind === "summarised" ? Sparkles : Clock;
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
      {/* A change of state (the countdown to quiet, or to summarised) crossfades its words, 150 ms. */}
      <span key={notice.kind} className="animate-in fade-in-0 duration-150">
        {words}
      </span>
      {inSidebar ? null : " "}
      {notice.kind === "quiet" && !inSidebar ? (
        <>
          <Link to={newChatPathFor(sessionKey)} className={linkClass} tabIndex={away}>
            New chat
          </Link>
          {" · "}
        </>
      ) : null}
      {settings.available && !inSidebar ? (
        <Link to={settings.linkTo(IDLE_SETTING_ADDRESS)} state={settings.linkState} className={linkClass} tabIndex={away}>
          Change this
        </Link>
      ) : null}
    </p>
  );
}
