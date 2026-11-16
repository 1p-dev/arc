// The two sections of Admin > Communications > Phone lines, each a heading
// with its count and line of explanation over its rows on one surface, and
// each with its own states: a skeleton once a read has lasted 300 ms, empty,
// and a failed read with Try again. The page owns the data and the calls.

import type { ReactNode } from "react";
import { AlertCircle, Phone, PhoneCall } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { COMMS_ACTION_BUTTON_CLASS } from "@/components/communications/communications-classes";
import { SectionSkeleton } from "@/components/communications/SectionSkeleton";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { PHONE_LINES_SKILL, type PhoneCallSummary, type PhoneLineSummary, type PhoneLineTestResult } from "@/lib/phone-lines";
import { PhoneCallsTable } from "./PhoneCallsTable";
import { PhoneLineRow } from "./PhoneLineRow";

export const NO_PHONE_LINES_MESSAGE = "No phone lines yet";
export const NO_PHONE_LINES_HINT = `Ask your agent to set one up: it needs an account with a telephony provider and a number there, and the ${PHONE_LINES_SKILL} skill walks it through.`;
export const NO_PHONE_CALLS_MESSAGE = "No calls yet";
export const NO_PHONE_CALLS_HINT = "The list fills as your lines take and make calls.";

function TryAgain({ refreshing, onRetry }: { refreshing: boolean; onRetry: () => void }) {
  return (
    <Button type="button" variant="outline" size="sm" className={COMMS_ACTION_BUTTON_CLASS} disabled={refreshing} onClick={onRetry}>
      Try again
    </Button>
  );
}

function ReadFailed({ title, message, refreshing, onRetry }: { title: string; message: string; refreshing: boolean; onRetry: () => void }) {
  return (
    <div role="alert">
      <EmptyState icon={AlertCircle} title={title} description={message} action={<TryAgain refreshing={refreshing} onRetry={onRetry} />} />
    </div>
  );
}

export function PhoneLinesSection({
  lines,
  error,
  refreshing,
  tests,
  busy,
  onRetry,
  onTest,
  onEdit,
  onRemove,
}: {
  lines: PhoneLineSummary[] | null;
  error: string | null;
  refreshing: boolean;
  tests: Record<string, PhoneLineTestResult>;
  busy: Record<string, boolean>;
  onRetry: () => void;
  onTest: (line: PhoneLineSummary) => void;
  onEdit: (line: PhoneLineSummary) => void;
  onRemove: (line: PhoneLineSummary) => void;
}) {
  const showSkeleton = useDelayedTrue(lines === null && !error, LOADER_DELAY_MS);

  let body: ReactNode;
  if (lines === null && error) {
    body = <ReadFailed title="Couldn’t load the phone lines" message={error} refreshing={refreshing} onRetry={onRetry} />;
  } else if (lines === null) {
    body = showSkeleton ? <SectionSkeleton label="Loading the phone lines" rows={2} heading={false} /> : null;
  } else if (lines.length === 0) {
    body = <EmptyState icon={Phone} title={NO_PHONE_LINES_MESSAGE} description={NO_PHONE_LINES_HINT} />;
  } else {
    body = (
      <>
        {error ? (
          <Notice role="alert" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>Couldn’t refresh the lines, so these are the last the runtime gave: {error}</NoticeText>
            <NoticeEnd>
              <TryAgain refreshing={refreshing} onRetry={onRetry} />
            </NoticeEnd>
          </Notice>
        ) : null}
        <ul className={SECTION_LIST_CLASS} aria-label="Phone lines">
          {lines.map((line) => (
            <PhoneLineRow
              key={line.lineId}
              line={line}
              test={tests[line.lineId]}
              testing={Boolean(busy[`test:${line.lineId}`])}
              removing={Boolean(busy[`remove:${line.lineId}`])}
              onTest={() => onTest(line)}
              onEdit={() => onEdit(line)}
              onRemove={() => onRemove(line)}
            />
          ))}
        </ul>
      </>
    );
  }

  return (
    <section aria-labelledby="phone-lines-heading" className="space-y-4">
      <SectionHeader
        headingId="phone-lines-heading"
        title="Lines"
        testId="phone-lines-header"
        count={lines && lines.length > 0 ? <SectionCount value={lines.length} label={lines.length === 1 ? "line" : "lines"} /> : undefined}
        description={`One number at a provider, answered by one agent. To add one, ask your agent; the ${PHONE_LINES_SKILL} skill walks it through.`}
      />
      {body}
    </section>
  );
}

export function PhoneCallsSection({
  calls,
  loaded,
  error,
  refreshing,
  hasMore,
  loadingMore,
  now,
  hangingUp,
  onRetry,
  onLoadMore,
  onHangUp,
}: {
  calls: PhoneCallSummary[];
  loaded: boolean;
  error: string | null;
  refreshing: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  now: Date;
  hangingUp: ReadonlySet<string>;
  onRetry: () => void;
  onLoadMore: () => void;
  onHangUp: (call: PhoneCallSummary) => void;
}) {
  const showSkeleton = useDelayedTrue(!loaded, LOADER_DELAY_MS);

  let body: ReactNode;
  if (error) {
    body = <ReadFailed title="Couldn’t load the calls" message={error} refreshing={refreshing} onRetry={onRetry} />;
  } else if (!loaded) {
    body = showSkeleton ? <SectionSkeleton label="Loading the calls" rows={3} heading={false} /> : null;
  } else if (calls.length === 0) {
    body = <EmptyState icon={PhoneCall} title={NO_PHONE_CALLS_MESSAGE} description={NO_PHONE_CALLS_HINT} />;
  } else {
    body = (
      <PhoneCallsTable
        calls={calls}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadMore={onLoadMore}
        now={now}
        hangingUp={hangingUp}
        onHangUp={onHangUp}
      />
    );
  }

  return (
    <section aria-labelledby="phone-calls-heading" className="space-y-4">
      <SectionHeader
        headingId="phone-calls-heading"
        title="Calls"
        testId="phone-calls-header"
        count={
          calls.length > 0 ? (
            <SectionCount value={calls.length} label={`${calls.length === 1 ? "call" : "calls"}${hasMore ? " so far" : ""}`} />
          ) : undefined
        }
        description="Every call your lines took or made, newest first. Open chat shows the call as the agent saw it."
      />
      {body}
    </section>
  );
}
