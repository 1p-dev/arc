import { useAuiState } from "@assistant-ui/store";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { loadPastCompactions } from "@/components/chat-settings/compaction/compaction-history";
import { readCompaction } from "@/components/chat-settings/compaction/compaction-read";
import { useChatSettingsRoute } from "@/components/chat-settings/useChatSettingsRoute";
import { useGateway } from "@/gateway/hooks";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { cacheNoticeAt, nextCacheNoticeChangeMs, simpleTime, type CacheLifetimeInput } from "@/lib/cache-notice";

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

  if (!facts || running || typing) return null;
  const notice = cacheNoticeAt({ now, ...facts });
  if (!notice) return null;
  const words = notice.kind === "tidied" ? TIDIED_WORDS : notice.kind === "quiet" ? QUIET_WORDS : countdownWords(simpleTime(notice.remainingMs));
  const linkClass = "underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm";
  return (
    <p data-cache-notice={notice.kind} className="text-sm leading-6 text-muted-foreground">
      {words}{" "}
      {notice.kind === "quiet" ? (
        <>
          <Link to={newChatPathFor(sessionKey)} className={linkClass}>
            New chat
          </Link>
          {" · "}
        </>
      ) : null}
      {settings.available ? (
        <Link to={settings.linkTo(IDLE_SETTING_ADDRESS)} state={settings.linkState} className={linkClass}>
          Change this
        </Link>
      ) : null}
    </p>
  );
}
