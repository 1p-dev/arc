/**
 * The entry, as one card above its conversation: who asks, the title once, the one-liner, the description and the
 * body in full, each choice with its own effect beside its button, and an agent's edit shown as an edit. A reply never
 * changes the card; replies sit in the conversation under it (D: an entry is understandable on its own).
 *
 * The card is a plain component with no place of its own: the entry view hands it to the real Thread (as the empty
 * thread's content before any reply, then in Thread's `leading` slot), so it can sit in the full-width page and panel
 * today, or a right-hand pane later.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Clock, Info, Minus, MoreHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InboxPriorityMarker } from "@/components/operator/InboxPriorityMarker";
import { NoticeBodyText, ReplyText } from "@/components/assistant-ui/thread/smart-text";
import { UiCardEntry } from "@/components/ui-cards/chat/UiCardEntry";
import { LabelledDivider } from "@/components/chat-settings/LabelledDivider";
import { PictureFrameContext } from "@/components/assistant-ui/thread/contexts";
import { EXPLAIN_FAILURE_WORDS, type ExplainResult, type QuestionExplain } from "@/lib/operator-explain";
import { CHOICE_LABEL_CHARS } from "@/lib/question-choices";
import type { EntryCard } from "@/lib/inbox/inbox-entry-thread";
import type { HistoryOutcomeKind } from "@/lib/inbox/inbox-model";
import { cn } from "@/lib/utils";
import { keepInPlace } from "@/lib/keep-in-place";
import { ENTRY_BODY_PICTURES } from "./inbox-pictures";
import { InboxSenderMark, type InboxAvatar } from "./InboxParts";

export type InboxEntryCardWho = { name: string; avatar?: InboxAvatar; project: string };

export type InboxEntryCardMarks = {
  /** "Due 22:46", "Was due 22:46", or nothing. */
  due?: string;
  urgency?: string;
  priority?: string;
  isInfo?: boolean;
  tags?: readonly string[];
  urgentReason?: string;
};

export type InboxEntryCardDecide = {
  onAnswer: (answer: string) => void;
  explain: QuestionExplain | null;
  /** One button in place of the choices: an information entry's Done, or an action prompt's own label. */
  single?: { label: string; onPress: () => void } | null;
  busy: boolean;
  /** Why the last press did not land. */
  error?: string;
};

export type InboxEntryCardProps = {
  card: EntryCard;
  who: InboxEntryCardWho;
  marks: InboxEntryCardMarks;
  /** "Asked 22:46 (16 Dec)", "Updated 10:46": the entry's own times, already in words. */
  times: { asked: string; updated?: string };
  /** Once settled: what was decided, in place of the choices. */
  outcome?: { kind?: HistoryOutcomeKind; label: string; summary?: string } | null;
  /** The choices, while the operator can still decide; nothing on an entry waiting on someone else. */
  decide?: InboxEntryCardDecide | null;
  canDismiss: boolean;
  canMarkUnread: boolean;
  onDismiss: () => void;
  onMarkUnread: () => void;
  compact?: boolean;
  /** On a phone: small side inset inside the thread's 10px padding; desktop has no side padding. */
  phone?: boolean;
  /** Left-aligned in the page pane, or centred inside the modal. */
  align?: "left" | "center";
};

type Explaining = { phase: "idle" } | { phase: "asking" } | { phase: "asked" } | { phase: "error"; message: string };
const refused = (result: ExplainResult): result is Extract<ExplainResult, { ok: false }> => !result.ok;
const BUTTON = "h-auto min-h-8 rounded-[18px] px-3 py-1.5 text-[13px] leading-[18px]";

function cut(label: string): { shown: string; cut: boolean } {
  const chars = Array.from(label);
  if (chars.length <= CHOICE_LABEL_CHARS) return { shown: label, cut: false };
  return { shown: `${chars.slice(0, CHOICE_LABEL_CHARS - 1).join("").trimEnd()}…`, cut: true };
}

/** The card's choices: each its own row, its effect beside the button (under it on a phone); Explain more last. */
function Choices({ card, decide, compact }: { card: EntryCard; decide: InboxEntryCardDecide; compact: boolean }) {
  const askedAt = decide.explain?.askedAt ?? null;
  const revision = card.revision ?? null;
  const [explaining, setExplaining] = useState<Explaining>({ phase: "idle" });
  const [seenAskedAt, setSeenAskedAt] = useState(askedAt);
  const [seenRevision, setSeenRevision] = useState(revision);
  if (seenAskedAt !== askedAt || seenRevision !== revision) {
    setSeenAskedAt(askedAt);
    setSeenRevision(revision);
    setExplaining({ phase: "idle" });
  }
  const asked = askedAt !== null || explaining.phase === "asked";
  const askToExplain = async () => {
    if (!decide.explain || explaining.phase === "asking") return;
    setExplaining({ phase: "asking" });
    try {
      const result = await decide.explain.ask();
      setExplaining(refused(result) ? { phase: "error", message: EXPLAIN_FAILURE_WORDS[result.reason] } : { phase: "asked" });
    } catch {
      setExplaining({ phase: "error", message: EXPLAIN_FAILURE_WORDS.unavailable });
    }
  };

  if (decide.single) {
    return (
      <Button type="button" className={BUTTON} disabled={decide.busy} onClick={decide.single.onPress}>
        {decide.single.label}
      </Button>
    );
  }
  return (
    <>
      {card.options.length > 0 ? (
        <ul data-testid="inbox-entry-choices" className="space-y-2" role="group" aria-label="Choices">
          {card.options.map((option) => {
            const recommended = option.label === card.recommendation;
            const label = cut(option.label);
            return (
              <li key={option.label} className={cn("flex gap-3", compact ? "flex-col gap-1" : "items-center")}>
                <Button
                  type="button"
                  variant={recommended ? "default" : "outline"}
                  disabled={decide.busy}
                  data-recommended={recommended ? "true" : undefined}
                  title={label.cut ? option.label : undefined}
                  aria-label={recommended ? `Recommended: ${option.label}` : label.cut ? option.label : undefined}
                  className={cn(BUTTON, "shrink-0 justify-center gap-1 [&_svg]:size-3.5", compact ? "self-start" : "w-44")}
                  onClick={() => decide.onAnswer(option.label)}
                >
                  {recommended ? <Check aria-hidden /> : null}
                  <span className="min-w-0 truncate">{label.shown}</span>
                </Button>
                {option.effect ? <span className="text-sm text-muted-foreground">{option.effect}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {decide.explain ? (
        asked ? (
          <p role="status" className="mt-2 px-1 text-xs text-muted-foreground">
            Asked to explain
          </p>
        ) : (
          <Button
            type="button"
            variant="ghost"
            disabled={decide.busy || explaining.phase === "asking"}
            title="Ask the chat that asked to explain this question. It is not an answer."
            className={cn(BUTTON, "mt-2 text-muted-foreground")}
            onClick={() => void askToExplain()}
          >
            {explaining.phase === "asking" ? "Asking…" : "Explain more"}
          </Button>
        )
      ) : null}
      {explaining.phase === "error" ? (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {explaining.message}
        </p>
      ) : null}
    </>
  );
}

/** The earlier wording of what the agent changed, shown when the operator opens it. */
function Earlier({ previous }: { previous: NonNullable<EntryCard["updated"]>["previous"] }) {
  const parts: ReactNode[] = [];
  if (previous.question) parts.push(<p key="q"><span className="font-medium text-foreground">The title read:</span> {previous.question}</p>);
  if (previous.oneLiner) parts.push(<p key="t"><span className="font-medium text-foreground">The one-liner read:</span> {previous.oneLiner}</p>);
  if (previous.description) parts.push(<div key="d"><p className="font-medium text-foreground">The description read:</p><ReplyText text={previous.description} /></div>);
  if (previous.body !== undefined) {
    parts.push(
      previous.body ? (
        <div key="b"><p className="font-medium text-foreground">The body read:</p><ReplyText text={previous.body} /></div>
      ) : (
        <p key="b">There was no body.</p>
      ),
    );
  }
  if (parts.length === 0) parts.push(<p key="n">Only the choices or the cards changed.</p>);
  return (
    <div data-testid="inbox-entry-earlier" className="mt-2 space-y-2 border-l-2 border-[hsl(var(--divider))] pl-3 text-sm text-muted-foreground">
      {parts}
    </div>
  );
}

/** Split an outcome whose summary already opens with its label (e.g. "Withdrawn" + "Withdrawn by Mai · …") so the word
 *  is never printed twice, keeping the lead medium-weight and any trailing detail muted. */
function outcomeParts(outcome: { label: string; summary?: string }): { lead: string; rest?: string } {
  const label = outcome.label.trim();
  const summary = outcome.summary?.trim() ?? "";
  if (!summary) return { lead: label };
  if (label && summary.toLowerCase() === label.toLowerCase()) return { lead: summary };
  if (label && summary.toLowerCase().startsWith(`${label.toLowerCase()} `)) {
    const dot = summary.indexOf(" · ");
    if (dot >= 0) return { lead: summary.slice(0, dot), rest: summary.slice(dot + 3) };
    return { lead: summary };
  }
  return { lead: label, rest: summary };
}

type OutcomeMark = "check" | "x" | "clock" | "minus" | "info";

/**
 * Icon and tone beside a settled entry's outcome: approved, answered, settled and opened entries keep the green tick;
 * denied and dismissed entries wear the muted cross used on settled permission, share, approval and card-response
 * lines (`PermissionRequestCard`, `ShareRequestCard`, `ExecApprovalCard`, `UiResponseCard`); expired entries wear the
 * muted clock; withdrawn, information and test entries wear quiet neutral marks instead of a green tick.
 */
function outcomeMark(kind: HistoryOutcomeKind | undefined): { Icon: typeof Check; tone: string; mark: OutcomeMark } {
  switch (kind) {
    case "denied":
    case "dismissed":
      return { Icon: X, tone: "text-muted-foreground", mark: "x" };
    case "expired":
      return { Icon: Clock, tone: "text-muted-foreground", mark: "clock" };
    case "withdrawn":
      return { Icon: Minus, tone: "text-muted-foreground", mark: "minus" };
    case "info":
    case "test":
      return { Icon: Info, tone: "text-muted-foreground", mark: "info" };
    case "answered":
    case "approved":
    case "settled_in_conversation":
    case "opened":
    default:
      return { Icon: Check, tone: "text-[hsl(var(--status-done))]", mark: "check" };
  }
}

export function InboxEntryCard({
  card,
  who,
  marks,
  times,
  outcome,
  decide,
  canDismiss,
  canMarkUnread,
  onDismiss,
  onMarkUnread,
  compact = false,
  phone = false,
  align = "center",
}: InboxEntryCardProps) {
  const [showEarlier, setShowEarlier] = useState(false);
  const earlierRowRef = useRef<HTMLParagraphElement>(null);
  const earlierTopBefore = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = earlierTopBefore.current;
    earlierTopBefore.current = null;
    if (before !== null && earlierRowRef.current) keepInPlace(earlierRowRef.current, before);
  }, [showEarlier]);
  const busy = decide?.busy === true;
  return (
    <PictureFrameContext.Provider value={ENTRY_BODY_PICTURES}>
    <section
      data-testid="inbox-entry-card"
      data-align={align}
      aria-label="The entry"
      className={cn("w-full max-w-[720px] text-left", align === "center" && "mx-auto", compact || phone ? "px-1.5 py-2" : "py-2")}
    >
      {/* Wraps rather than cuts: on a phone the project and the due date go to a second line, never to "…". */}
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <InboxSenderMark from={who.name} avatar={who.avatar} size="sm" />
        <span data-testid="inbox-entry-who" className="min-w-0 break-words">
          <span className="font-medium text-foreground">{who.name}</span>
          {who.project ? <span> · {who.project}</span> : null}
          {marks.due ? <span> · {marks.due}</span> : null}
        </span>
        <InboxPriorityMarker urgency={marks.urgency} priority={marks.priority} isInfo={marks.isInfo} variant="chip" />
        {!compact
          ? (marks.tags ?? []).map((tag) => (
              <span key={tag} className="shrink-0">
                #{tag}
              </span>
            ))
          : null}
        {canDismiss || canMarkUnread ? (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {canDismiss ? (
              <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={onDismiss}>
                Dismiss
              </Button>
            ) : null}
            {canMarkUnread ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label="More for this entry" disabled={busy}>
                    <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={onMarkUnread}>Mark unread</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </span>
        ) : null}
      </header>
      {marks.urgentReason ? <p className="mt-1 text-xs text-muted-foreground">Urgent · {marks.urgentReason}</p> : null}

      <h3 data-testid="inbox-entry-title" className={cn("mt-3 font-semibold tracking-[-0.01em] text-foreground", compact ? "text-base" : "text-lg")}>
        {card.question}
      </h3>
      {card.oneLiner ? <p className="mt-1 text-sm text-muted-foreground">{card.oneLiner}</p> : null}
      {card.description ? (
        <div data-testid="inbox-entry-description" className="mt-3">
          {card.untrustedDescription ? <NoticeBodyText text={card.description} /> : <ReplyText text={card.description} />}
        </div>
      ) : null}
      {card.body.markdown ? (
        <div data-testid="inbox-entry-body" className="mt-3">
          <ReplyText text={card.body.markdown} />
        </div>
      ) : null}
      {card.body.uiIds.map((uiId) => (
        <div key={uiId} className="mt-3">
          <UiCardEntry args={{ uiId }} toolCallId={`inbox-body:${uiId}`} result={JSON.stringify({ uiId })} isRunning={false} />
        </div>
      ))}

      <p ref={earlierRowRef} className="mt-3 text-xs text-muted-foreground">
        {times.asked}
        {card.updated ? (
          <>
            <span> · </span>
            <span data-testid="inbox-entry-updated" className="font-medium text-foreground">
              {times.updated ?? "Updated"}
            </span>
            <span> · </span>
            <button
              type="button"
              aria-expanded={showEarlier}
              className="underline decoration-[hsl(var(--divider))] underline-offset-2 hover:text-foreground"
              onClick={() => {
                earlierTopBefore.current = earlierRowRef.current?.getBoundingClientRect().top ?? null;
                setShowEarlier((open) => !open);
              }}
            >
              {showEarlier ? "Hide the earlier version" : "See the earlier version"}
            </button>
          </>
        ) : null}
      </p>
      {card.updated && showEarlier ? <Earlier previous={card.updated.previous} /> : null}

      {outcome || decide ? (
        <div className="mt-4 border-t border-border pt-4">
          {outcome ? (
            (() => {
              const parts = outcomeParts(outcome);
              const { Icon, tone, mark } = outcomeMark(outcome.kind);
              return (
                <p
                  data-testid="inbox-entry-outcome"
                  data-outcome-kind={outcome.kind}
                  data-outcome-mark={mark}
                  className="flex items-center gap-2 text-sm text-foreground"
                >
                  <Icon className={cn("h-4 w-4 shrink-0", tone)} aria-hidden="true" />
                  <span className="font-medium">{parts.lead}</span>
                  {parts.rest ? <span className="text-muted-foreground">· {parts.rest}</span> : null}
                </p>
              );
            })()
          ) : null}
          {decide && (!outcome || decide.single) ? (
            <div className={outcome ? "mt-3" : undefined}>
              <Choices card={card} decide={decide} compact={compact} />
            </div>
          ) : null}
          {decide?.error ? (
            <p role="alert" className="mt-1.5 text-xs text-destructive">
              {decide.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
    </PictureFrameContext.Provider>
  );
}

/**
 * The card, then the line that starts the conversation, once there is one. A settled entry folds its conversation
 * behind that line, with its count, and opens it on a press.
 */
export function InboxEntryLeading({
  children,
  conversation,
  conversationLabel = "Conversation",
  messages,
  onToggle,
  compact = false,
  align = "center",
}: {
  children: ReactNode;
  /** "none" before any reply (no line at all), "open" with replies, "folded" once settled. */
  conversation: "none" | "open" | "folded";
  /** Heading on the divider above the replies ("Conversation", or "Conversation with <agent>" on an owned flow). */
  conversationLabel?: string;
  messages: number;
  onToggle?: () => void;
  compact?: boolean;
  /** Left-aligned in the page pane, or centred inside the modal. */
  align?: "left" | "center";
}) {
  return (
    <div
      data-testid="inbox-entry-leading"
      className={cn("w-full shrink-0", compact ? "pt-1" : "pt-2", conversation === "none" && "pb-4")}
    >
      {children}
      {conversation === "none" ? null : (
        <div className={cn("mt-6 w-full max-w-[720px]", align === "center" && "mx-auto")}>
          {conversation === "folded" ? (
            <button
              type="button"
              aria-expanded="false"
              data-testid="inbox-entry-conversation-folded"
              className="flex w-full items-center gap-3 text-xs text-muted-foreground hover:text-foreground"
              onClick={onToggle}
            >
              <span className="h-px flex-1 bg-[hsl(var(--divider))]" />
              <span className="flex items-center gap-1">
                {conversationLabel} · {messages} {messages === 1 ? "message" : "messages"}
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="h-px flex-1 bg-[hsl(var(--divider))]" />
            </button>
          ) : (
            <LabelledDivider label={conversationLabel} data-testid="inbox-entry-conversation" />
          )}
        </div>
      )}
    </div>
  );
}
