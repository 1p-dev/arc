import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, Flag, MessageSquare, Play, Volume2, VolumeX, X } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useJobsApi, useOperatorInbox, type MailboxMessage, type Run } from "@/gateway/jobsApi";
import { cn } from "@/lib/utils";

const SOUND_SETTING_KEY = "agency-agent:operator-inbox-sound";
const SESSION_KEY_REGEX = /\bagent:[^\s)\],;]+/;
const UUID_IN_PARENS_REGEX = /\(([0-9a-fA-F-]{36})\)/g;

let alertAudioContext: AudioContext | null = null;

function timeAgo(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function readSoundPreference(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SOUND_SETTING_KEY);
    if (raw === null) return true;
    return raw !== "0";
  } catch {
    return true;
  }
}

function writeSoundPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SOUND_SETTING_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage failures.
  }
}

function extractSessionKey(input?: string): string | null {
  if (!input) return null;
  const match = input.match(SESSION_KEY_REGEX);
  if (!match) return null;
  return match[0].replace(/[),.;]+$/, "");
}

function extractRunIds(input: string): string[] {
  const matches = Array.from(input.matchAll(UUID_IN_PARENS_REGEX));
  return matches.map((match) => match[1]);
}

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

async function playAlertSound(): Promise<void> {
  if (typeof window === "undefined") return;
  const AudioContextCtor = window.AudioContext ?? (window as AudioWindow).webkitAudioContext;
  if (!AudioContextCtor) return;

  if (!alertAudioContext) {
    alertAudioContext = new AudioContextCtor();
  }

  if (alertAudioContext.state === "suspended") {
    try {
      await alertAudioContext.resume();
    } catch {
      return;
    }
  }

  const makeTone = (startTime: number, fromHz: number, toHz: number) => {
    const oscillator = alertAudioContext!.createOscillator();
    const gain = alertAudioContext!.createGain();

    oscillator.type = "triangle";
    oscillator.frequency.setValueAtTime(fromHz, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(toHz, startTime + 0.12);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.06, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.16);

    oscillator.connect(gain);
    gain.connect(alertAudioContext!.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.17);
  };

  const now = alertAudioContext.currentTime;
  makeTone(now, 980, 760);
  makeTone(now + 0.18, 1040, 820);
}

const runPriority: Record<Run["status"], number> = {
  active: 5,
  pending: 4,
  planned: 3,
  done: 2,
  failed: 1,
};

export default function OperatorInbox() {
  const navigate = useNavigate();
  const api = useJobsApi();
  const { messages, unreadCount, markRead, markAllRead } = useOperatorInbox({
    includeRead: false,
    onlyInputNeeded: false,
    toOperatorOnly: true,
    onlyTaskFailureAlerts: true,
    limit: 50,
    offset: 0,
  });
  const [open, setOpen] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readSoundPreference());
  const [hasFreshUnread, setHasFreshUnread] = useState(false);
  const [startingMessageId, setStartingMessageId] = useState<string | null>(null);
  const [openingMessageId, setOpeningMessageId] = useState<string | null>(null);
  const initializedRef = useRef(false);
  const knownMessageIdsRef = useRef<Set<string>>(new Set());
  const sessionKeyCacheRef = useRef<Map<string, string>>(new Map());

  const parseUnblockedRunIds = (body: string): string[] => {
    const marker = "Unblocked runs:";
    const idx = body.indexOf(marker);
    if (idx < 0) return [];
    return extractRunIds(body.slice(idx + marker.length));
  };

  useEffect(() => {
    writeSoundPreference(soundEnabled);
  }, [soundEnabled]);

  useEffect(() => {
    const nextKnown = new Set(messages.map((msg) => msg.id));

    if (!initializedRef.current) {
      initializedRef.current = true;
      knownMessageIdsRef.current = nextKnown;
      return;
    }

    const prevKnown = knownMessageIdsRef.current;
    const hasNewMessages = messages.some((msg) => !prevKnown.has(msg.id));
    knownMessageIdsRef.current = nextKnown;

    if (!hasNewMessages) {
      if (messages.length === 0) setHasFreshUnread(false);
      return;
    }

    if (!open) setHasFreshUnread(true);
    if (soundEnabled) void playAlertSound();
  }, [messages, open, soundEnabled]);

  useEffect(() => {
    if (open) setHasFreshUnread(false);
  }, [open]);

  useEffect(() => {
    if (unreadCount === 0) setHasFreshUnread(false);
  }, [unreadCount]);

  const startNextRun = async (jobId: string, messageId: string, body: string) => {
    const runId = parseUnblockedRunIds(body)[0];
    if (!runId) return;

    setStartingMessageId(messageId);
    try {
      const res = await api.startRun(jobId, runId);
      if (!res.ok) return;
      const payload = res.payload as { sessionKey: string };
      sessionKeyCacheRef.current.set(jobId, payload.sessionKey);
      await markRead([messageId]).catch(() => {});
      setOpen(false);
      navigate(`/?session=${encodeURIComponent(payload.sessionKey)}`);
    } finally {
      setStartingMessageId(null);
    }
  };

  const resolveSessionKey = useCallback(
    async (msg: MailboxMessage): Promise<string | null> => {
      const inlineSessionKey = extractSessionKey(msg.body) ?? extractSessionKey(msg.subject);
      if (inlineSessionKey) return inlineSessionKey;

      const cached = sessionKeyCacheRef.current.get(msg.jobId);
      if (cached) return cached;

      const detail = await api.getJob(msg.jobId);
      if (!detail) return null;

      const referencedRunIds = extractRunIds(msg.body);
      const sessionFromReferencedRun = referencedRunIds
        .map((runId) => detail.runs.find((run) => run.id === runId)?.coordinatorSessionKey)
        .find((key): key is string => Boolean(key));

      const sessionFromRuns = [...detail.runs]
        .sort((a, b) => (runPriority[b.status] - runPriority[a.status]) || b.order - a.order)
        .find((run) => Boolean(run.coordinatorSessionKey))
        ?.coordinatorSessionKey;

      const resolved =
        sessionFromReferencedRun ??
        sessionFromRuns ??
        detail.job.team.coordinator.sessionKey ??
        null;

      if (resolved) {
        sessionKeyCacheRef.current.set(msg.jobId, resolved);
      }

      return resolved;
    },
    [api],
  );

  const openAlertChat = useCallback(
    async (msg: MailboxMessage) => {
      if (openingMessageId || startingMessageId) return;
      setOpeningMessageId(msg.id);

      try {
        await markRead([msg.id]).catch(() => {});
        const sessionKey = await resolveSessionKey(msg);
        setOpen(false);

        if (sessionKey) {
          navigate(`/?session=${encodeURIComponent(sessionKey)}`);
          return;
        }

        navigate(`/jobs/${encodeURIComponent(msg.jobId)}`);
      } finally {
        setOpeningMessageId(null);
      }
    },
    [markRead, navigate, openingMessageId, resolveSessionKey, startingMessageId],
  );

  const shouldFlash = hasFreshUnread && unreadCount > 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            "relative h-10 w-10 rounded-xl border flex items-center justify-center transition-all",
            unreadCount > 0
              ? "border-destructive/60 bg-destructive/10 text-destructive shadow-sm"
              : "border-border bg-card text-muted-foreground hover:bg-accent",
            shouldFlash && "alert-bell-flash",
          )}
          aria-label={`Operator alerts${unreadCount > 0 ? ` (${unreadCount} unread)` : ""}`}
          title="Operator alerts"
        >
          <Bell className={cn("w-5 h-5", unreadCount > 0 ? "text-destructive" : "text-muted-foreground", shouldFlash && "alert-bell-icon-flash")} />
          {unreadCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[1.2rem] h-5 px-1 rounded-full bg-destructive text-destructive-foreground text-[11px] font-bold flex items-center justify-center">
              {unreadCount > 9 ? "9+" : unreadCount}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[24rem] p-0">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <span className="text-sm font-semibold text-foreground">Operator Alerts</span>
          {unreadCount > 0 && (
            <button
              onClick={() => markAllRead()}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              Mark all read
            </button>
          )}
        </div>
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-muted/20">
          <div className="flex items-center gap-2">
            {soundEnabled ? <Volume2 className="w-3.5 h-3.5 text-muted-foreground" /> : <VolumeX className="w-3.5 h-3.5 text-muted-foreground" />}
            <span className="text-xs text-foreground">Sound alerts</span>
          </div>
          <Switch checked={soundEnabled} onCheckedChange={(checked) => setSoundEnabled(Boolean(checked))} aria-label="Toggle alert sound" />
        </div>
        <div className="h-[min(22rem,calc(100vh-14rem))] overflow-y-auto">
          <div className="px-3 py-2 pr-5 space-y-2">
          {messages.length === 0 ? (
            <p className="text-xs text-muted-foreground text-center py-8">No alerts</p>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className="rounded-lg border border-border bg-card/70"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    void openAlertChat(msg);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      void openAlertChat(msg);
                    }
                  }}
                  className={cn(
                    "rounded-lg border border-transparent px-3 py-2 transition-colors",
                    openingMessageId === msg.id ? "bg-accent" : "hover:bg-muted/60 hover:border-border",
                  )}
                  title="Open chat"
                >
                  {msg.subject?.startsWith("Run completed:") && (
                    <div className="flex items-center gap-1 text-[11px] text-info mb-1">
                      <Flag className="w-3 h-3" />
                      <span>Checkpoint reached</span>
                    </div>
                  )}
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 pr-1">
                      {msg.subject && (
                        <p className="text-sm font-medium text-foreground truncate">{msg.subject}</p>
                      )}
                      <p className="text-xs text-muted-foreground line-clamp-3 break-words mt-0.5">{msg.body}</p>
                      <div className="flex items-center gap-2 mt-1 flex-wrap">
                        <span className="text-[11px] text-muted-foreground">{msg.fromAgentId}</span>
                        <span className="text-[11px] text-muted-foreground">&middot;</span>
                        <span className="text-[11px] text-muted-foreground">{timeAgo(msg.sentAt)}</span>
                        {openingMessageId === msg.id && <span className="text-[11px] text-info">Opening chat...</span>}
                      </div>
                      {msg.subject?.startsWith("Run completed:") && parseUnblockedRunIds(msg.body).length > 0 && (
                        <button
                          onClick={(event) => {
                            event.stopPropagation();
                            void startNextRun(msg.jobId, msg.id, msg.body);
                          }}
                          disabled={startingMessageId === msg.id || openingMessageId === msg.id}
                          className="mt-2 inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-primary/10 text-primary hover:bg-primary/20 transition-colors disabled:opacity-60"
                        >
                          <Play className="w-3 h-3" />
                          {startingMessageId === msg.id ? "Starting..." : "Start next run"}
                        </button>
                      )}
                    </div>
                    <button
                      onClick={(event) => {
                        event.stopPropagation();
                        void markRead([msg.id]);
                      }}
                      className="shrink-0 p-1 rounded hover:bg-muted transition-colors"
                      title="Dismiss alert"
                    >
                      <X className="w-3 h-3 text-muted-foreground" />
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
          </div>
        </div>
        <div className="border-t border-border p-2">
          <button
            onClick={() => {
              setOpen(false);
              navigate("/activity");
            }}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <MessageSquare className="w-3.5 h-3.5" />
            Open Messages page
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

