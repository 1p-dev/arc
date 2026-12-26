import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { TerminalSquare } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { readOlderHarnessSessions } from "@/gateway/harnessOlderSessions";
import { harnessSettingsFault, type HarnessPoolSession, type HarnessPoolView } from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { acpHarnessSessionTag } from "@/lib/acp-harness";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { formatExactInstant, formatRelativeInstant, formatTimeUntil } from "@/lib/duration";
import { cn } from "@/lib/utils";
import {
  harnessLabel,
  sessionAccountNames,
  sessionStanding,
  STANDING_CLASSES,
  STANDING_TITLES,
  STANDING_WORDS,
  waitingCount,
} from "./model";

/** Rows shown before "Show all", for a runtime that still sends every session in one list. */
export const SESSIONS_SHOWN = 12;

/**
 * The harness's sessions, newest activity first: its label, what it is doing, the account the pool has it on (one per
 * provider; none until its key is first served, and none again after a restart) or, on a machine-signed-in harness, the
 * computer and sign-in it runs on, whether it waits for an account, and when it last did anything. A row opens the
 * session's chat. The runtime sends the live sessions and only a count of the older ones (`olderSessions`), which are
 * read a page at a time when the operator opens them; a runtime without `olderSessions` sends them all, and the list
 * then shows the first 12 with "Show all".
 */
export function HarnessSessionsSection({ view, now }: { view: HarnessPoolView; now: number }) {
  const name = harnessLabel(view.harness);
  const waiting = waitingCount(view);
  const running = view.sessions.filter((session) => sessionStanding(session) === "working").length;
  const paged = view.olderSessions !== undefined;
  const legacy = useLegacyShowAll(view.sessions);
  const older = useOlderSessions(view.harness, view.olderSessions?.total ?? 0);
  const shown = paged ? [...view.sessions, ...older.sessions] : legacy.shown;
  const empty = view.sessions.length === 0 && (view.olderSessions?.total ?? 0) === 0;
  return (
    <section aria-labelledby="harness-sessions-heading" data-harness-sessions className="space-y-4">
      <SectionHeader
        headingId="harness-sessions-heading"
        title="Sessions"
        testId="harness-sessions-header"
        count={
          empty ? undefined : paged ? (
            <>
              <SectionCount value={view.sessions.length} label="live" />
              {`, ${running} running`}
              {waiting > 0 ? `, ${waiting} waiting` : ""}
            </>
          ) : (
            <>
              <SectionCount value={view.sessions.length} label={view.sessions.length === 1 ? "session" : "sessions"} />
              {waiting > 0 ? `, ${waiting} waiting` : ""}
            </>
          )
        }
        description={
          paged
            ? `${name} sessions running now, waiting, needing attention or used in the last day, newest first.`
            : `The ${name} sessions your agents have started. Each keeps its account until it has to leave it.`
        }
      />
      {empty ? (
        <div className={SECTION_LIST_CLASS}>
          <EmptyState
            icon={TerminalSquare}
            title={`No ${name} sessions yet`}
            description={`A session shows here once an agent starts ${name}.`}
          />
        </div>
      ) : shown.length > 0 ? (
        <div className={SECTION_LIST_CLASS}>
          <ul aria-label={`${name} sessions`} className="divide-y divide-border">
            {shown.map((session) => (
              <SessionRow key={session.sessionKey} view={view} session={session} now={now} />
            ))}
          </ul>
        </div>
      ) : (
        <p className="px-1 text-sm text-muted-foreground" data-harness-sessions-none-live>
          Nothing live now.
        </p>
      )}
      {paged ? (
        <OlderSessionsControl total={view.olderSessions?.total ?? 0} older={older} />
      ) : view.sessions.length > SESSIONS_SHOWN ? (
        <Button type="button" variant="ghost" size="sm" className="h-11 text-xs sm:h-8" onClick={legacy.toggle}>
          {legacy.all ? "Show fewer" : `Show all ${view.sessions.length}`}
        </Button>
      ) : null}
    </section>
  );
}

function useLegacyShowAll(sessions: HarnessPoolSession[]) {
  const [all, setAll] = useState(false);
  return {
    all,
    shown: all ? sessions : sessions.slice(0, SESSIONS_SHOWN),
    toggle: () => setAll((on) => !on),
  };
}

type OlderState = {
  open: boolean;
  sessions: HarnessPoolSession[];
  nextCursor?: string;
  loading: boolean;
  error: string | null;
  showMore: () => void;
  hide: () => void;
};

/** The older sessions, read a page at a time on request and dropped again when hidden. */
function useOlderSessions(harness: string, total: number): OlderState {
  const gw = useGateway();
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<HarnessPoolSession[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const [seenHarness, setSeenHarness] = useState(harness);
  if (seenHarness !== harness) {
    setSeenHarness(harness);
    setOpen(false);
    setSessions([]);
    setNextCursor(undefined);
    setError(null);
  }

  const showMore = useCallback(() => {
    if (total === 0) return;
    const id = ++seq.current;
    const cursor = open ? nextCursor : undefined;
    setLoading(true);
    setError(null);
    void readOlderHarnessSessions(gw, harness, cursor)
      .then((page) => {
        if (id !== seq.current) return;
        setSessions((rows) => (cursor ? [...rows, ...page.sessions] : page.sessions));
        setNextCursor(page.nextCursor);
        setOpen(true);
      })
      .catch((failure: unknown) => {
        if (id !== seq.current) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (id === seq.current) setLoading(false);
      });
  }, [gw, harness, open, nextCursor, total]);

  const hide = useCallback(() => {
    seq.current += 1;
    setOpen(false);
    setSessions([]);
    setNextCursor(undefined);
    setLoading(false);
    setError(null);
  }, []);

  return { open, sessions, nextCursor, loading, error, showMore, hide };
}

function OlderSessionsControl({ total, older }: { total: number; older: OlderState }) {
  if (total === 0) return null;
  const count = total.toLocaleString("en-GB");
  return (
    <div className="flex flex-wrap items-center gap-2" data-harness-older-sessions>
      {!older.open ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-11 text-xs sm:h-8"
          disabled={older.loading}
          onClick={older.showMore}
        >
          {`Show older (${count})`}
        </Button>
      ) : (
        <>
          {older.nextCursor ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-11 text-xs sm:h-8"
              disabled={older.loading}
              onClick={older.showMore}
            >
              {`Show more older (${older.sessions.length.toLocaleString("en-GB")} of ${count})`}
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="sm" className="h-11 text-xs sm:h-8" onClick={older.hide}>
            Hide older
          </Button>
        </>
      )}
      {older.error ? (
        <span role="status" className="text-xs text-[hsl(var(--tone-warning-fg))]">
          {`Couldn't load older sessions: ${older.error}`}
        </span>
      ) : null}
    </div>
  );
}

function SessionRow({ view, session, now }: { view: HarnessPoolView; session: HarnessPoolSession; now: number }) {
  const standing = sessionStanding(session);
  const accounts = sessionAccountNames(view, session);
  // The accounts in the answer aren't the ones it uses while the saved settings can't be read: name only its computer.
  const accountsUnknown = harnessSettingsFault(view) !== null;
  const title = session.label?.trim() || `Session ${acpHarnessSessionTag(session.sessionKey)}`;
  const back = session.waiting ? formatTimeUntil(session.waiting.until, now) : "";
  const last = formatRelativeInstant(session.lastActivityAt, now, { midSentence: true });
  return (
    <li data-harness-session={session.sessionKey} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 sm:px-5">
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to={chatPathForSessionKey(session.sessionKey)}
            className="-my-1.5 flex min-h-8 max-w-full items-center rounded-md py-1.5 text-sm font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:my-0 [@media(pointer:coarse)]:min-h-11"
          >
            <span className="truncate">{title}</span>
          </Link>
          <span
            title={STANDING_TITLES[standing]}
            className={cn(
              "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium [corner-shape:round]",
              STANDING_CLASSES[standing],
            )}
          >
            {STANDING_WORDS[standing]}
          </span>
        </div>
        <p className="text-xs leading-[18px] text-muted-foreground">
          {accountsUnknown ? (
            session.machine ? (
              `On ${session.machine.name}${session.machine.home ? ` (~/${session.machine.home})` : ""}`
            ) : null
          ) : session.machine && view.transportMode === "machine-signed-in" ? (
            <>
              On {session.machine.name}
              {session.machine.home ? ` (~/${session.machine.home})` : ""}
              {session.machine.account ? ` · ${session.machine.account}` : ""}
            </>
          ) : accounts.length > 0 ? (
            <>
              On {accounts.join(" and ")}
              {session.machine ? ` · ${session.machine.name}` : ""}
            </>
          ) : (
            <span title="The pool picks an account when the session's next request arrives, and forgets the choice when the runtime restarts.">
              No account yet
            </span>
          )}
          {session.waiting ? (
            <span className="text-[hsl(var(--tone-warning-fg))]">
              {accountsUnknown && !session.machine ? null : " · "}
              {back ? `Account back in ${back}` : "Account back any moment"}
            </span>
          ) : null}
        </p>
      </div>
      <p className="shrink-0 text-xs text-muted-foreground" title={formatExactInstant(session.lastActivityAt)}>
        Last active {last}
      </p>
    </li>
  );
}
