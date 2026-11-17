import { useState } from "react";
import { Link } from "react-router-dom";
import { TerminalSquare } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { HarnessPoolSession, HarnessPoolView } from "@/gateway/harnessPool";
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

/** Rows shown before "Show all": sessions pile up, newest first, and the page is not a log. */
export const SESSIONS_SHOWN = 12;

/**
 * The harness's live sessions, newest activity first: its label, what it is doing, the account the pool has it on
 * (one per provider; none until its key is first served, and none again after a restart), whether it waits for an
 * account, and when it last did anything. A row opens the session's chat.
 */
export function HarnessSessionsSection({ view, now }: { view: HarnessPoolView; now: number }) {
  const [all, setAll] = useState(false);
  const name = harnessLabel(view.harness);
  const waiting = waitingCount(view);
  const shown = all ? view.sessions : view.sessions.slice(0, SESSIONS_SHOWN);
  return (
    <section aria-labelledby="harness-sessions-heading" data-harness-sessions className="space-y-4">
      <SectionHeader
        headingId="harness-sessions-heading"
        title="Sessions"
        testId="harness-sessions-header"
        count={
          view.sessions.length > 0 ? (
            <>
              <SectionCount value={view.sessions.length} label={view.sessions.length === 1 ? "session" : "sessions"} />
              {waiting > 0 ? `, ${waiting} waiting` : ""}
            </>
          ) : undefined
        }
        description={`The ${name} sessions your agents have started. Each keeps its account until the account reaches a limit.`}
      />
      <div className={SECTION_LIST_CLASS}>
        {view.sessions.length === 0 ? (
          <EmptyState
            icon={TerminalSquare}
            title={`No ${name} sessions yet`}
            description={`A session shows here once an agent starts ${name}.`}
          />
        ) : (
          <ul aria-label={`${name} sessions`} className="divide-y divide-border">
            {shown.map((session) => (
              <SessionRow key={session.sessionKey} view={view} session={session} now={now} />
            ))}
          </ul>
        )}
      </div>
      {view.sessions.length > SESSIONS_SHOWN ? (
        <Button type="button" variant="ghost" size="sm" className="h-11 text-xs sm:h-8" onClick={() => setAll((on) => !on)}>
          {all ? "Show fewer" : `Show all ${view.sessions.length}`}
        </Button>
      ) : null}
    </section>
  );
}

function SessionRow({ view, session, now }: { view: HarnessPoolView; session: HarnessPoolSession; now: number }) {
  const standing = sessionStanding(session);
  const accounts = sessionAccountNames(view, session);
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
          {accounts.length > 0 ? (
            <>On {accounts.join(" and ")}</>
          ) : (
            <span title="The pool picks an account when the session's next request arrives, and forgets the choice when the runtime restarts.">
              No account yet
            </span>
          )}
          {session.waiting ? (
            <span className="text-[hsl(var(--tone-warning-fg))]">
              {" · "}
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

