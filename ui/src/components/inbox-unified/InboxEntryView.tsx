/**
 * One Inbox entry, in the area under the Inbox's top bar (panel, page or phone sheet): the real Thread and the real
 * composer over the entry's own thread, with its header scrolled at the top, its body as the agent's opening message,
 * and the answer bar docked over the composer: the chat's own components, never a copy.
 *
 * Every send from here answers this entry: the runtime's entry mode (AgentRuntimeProvider `inboxEntry`) routes the
 * composer, dictation, attachments, voice notes and card presses to `operator.replyToRequest` and nowhere else. An
 * entry the operator can't reply to gets no sender, so nothing it shows can send.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import Thread from "@/components/assistant-ui/thread";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { InboxPriorityMarker } from "@/components/operator/InboxPriorityMarker";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useGateway } from "@/gateway/hooks";
import { useInboxApi } from "@/gateway/inboxApi";
import { explainRequest } from "@/lib/operator-explain";
import { senderOf, type HistoryRow, type InboxRequest, type WaitingRow } from "@/lib/inbox/inbox-model";
import { entryOfferOf, entryRowOf, entryThreadRows } from "@/lib/inbox/inbox-entry-thread";
import { useInboxEntry } from "@/lib/inbox/useInboxEntry";
import { runnableAction, useOperatorActionRunner } from "@/hooks/useOperatorActionRunner";
import type { OperatorRequest, OperatorRequestAction } from "@/gateway/jobsApi";
import { AnswerBar } from "./AnswerBar";
import { HiddenCardActionsContext, collectHiddenCardActions } from "@/components/ui-cards/chat/lifted-actions";
import type { InboxEntryViewProps } from "./inbox-entry-seam";

/** An action prompt's button: its own label, else what it does. */
function actionLabel(action: OperatorRequestAction): string {
  if (action.label?.trim()) return action.label.trim();
  if (action.kind === "open_chat") return "Open the chat";
  if (action.kind === "site_assist") return "Open Help";
  if (action.kind === "open_path") return "Open the page";
  return "Restore my settings";
}

function isoMs(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** What the choices do, in one line, from the entry's own effect lines. */
function choicesNote(request: InboxRequest | null): string {
  const details = Array.isArray(request?.optionDetails) ? (request?.optionDetails as Array<{ label?: unknown; effect?: unknown }>) : [];
  const effects = details
    .map((detail) => (typeof detail?.effect === "string" ? detail.effect.trim() : ""))
    .filter((effect) => effect.length > 0);
  if (effects.length > 0) return effects.map((effect) => (/[.!?]$/.test(effect) ? effect : `${effect}.`)).join(" ");
  const tagline = typeof request?.tagline === "string" ? request.tagline.trim() : "";
  return tagline;
}

/** The entry's header, scrolled with the thread: who and where from, its marks, then its outcome once settled. */
function EntryHeader({
  waiting,
  history,
  agentName,
  canDismiss,
  canMarkUnread,
  busy,
  onDismiss,
  onMarkUnread,
}: {
  waiting: WaitingRow | null;
  history: HistoryRow | null;
  agentName: string;
  canDismiss: boolean;
  canMarkUnread: boolean;
  busy: boolean;
  onDismiss: () => void;
  onMarkUnread: () => void;
}) {
  const row = waiting ?? history;
  if (!row) return null;
  const project = row.project;
  return (
    <header data-testid="inbox-entry-header" className="px-1 pb-2 pt-1">
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          <span className="font-medium text-foreground">{agentName}</span>
          {project ? <span> · {project}</span> : null}
          {waiting?.timeLabel ? <span> · {waiting.timeLabel}</span> : history?.timeLabel ? <span> · {history.timeLabel}</span> : null}
        </span>
        {waiting ? (
          <InboxPriorityMarker urgency={waiting.urgency} priority={waiting.priority} isInfo={waiting.isInfo} variant="chip" />
        ) : null}
        {row.freeTags.map((tag) => (
          <span key={tag} className="shrink-0">#{tag}</span>
        ))}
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
      </div>
      {waiting?.urgentReason ? <p className="mt-1 text-xs text-muted-foreground">Urgent · {waiting.urgentReason}</p> : null}
      {history ? (
        <p data-testid="inbox-entry-outcome" className="mt-1 text-sm text-foreground">
          <span className="font-medium">{history.outcomeLabel}</span>
          {history.outcomeSummary ? <span className="text-muted-foreground"> · {history.outcomeSummary}</span> : null}
        </p>
      ) : null}
    </header>
  );
}

export function InboxEntryView({ entryId, allProjects, from, row, form, onBack, onChanged, onTitle }: InboxEntryViewProps) {
  const gateway = useGateway();
  const api = useInboxApi();
  const entry = useInboxEntry({ entryId, allProjects });
  const thread = entry.thread;
  const request = ((thread?.request ?? row?.raw) ?? null) as InboxRequest | null;
  const offer = entryOfferOf(thread, request);
  const { waiting, history } = entryRowOf(thread, row);
  const subject = (waiting ?? history)?.subject ?? "";
  const [busy, setBusy] = useState(false);
  const [barError, setBarError] = useState("");

  useEffect(() => {
    if (subject) onTitle(subject);
  }, [onTitle, subject]);

  const sender = request ? senderOf(request) : null;
  const agentId = thread?.replyTarget?.agentId || sender?.agentId || "";
  const agentName = thread?.replyTarget?.agentName || sender?.name || "Agent";
  // Waiting on others is read-only, and so is an entry with no one to reply to: neither has a sender.
  const readOnly = from === "others" || !offer.canReply;
  const messages = useMemo(() => entryThreadRows(thread, (row?.raw ?? null) as InboxRequest | null), [thread, row?.raw]);
  // A card action the entry lifted into its bar shows there only, never also in the body's card.
  const optionDetails = request?.optionDetails;
  const optionFromCard = request?.optionFromCard;
  const hiddenCardActions = useMemo(
    () =>
      collectHiddenCardActions({
        optionDetails: Array.isArray(optionDetails) ? (optionDetails as Parameters<typeof collectHiddenCardActions>[0]["optionDetails"]) : undefined,
        optionFromCard:
          optionFromCard && typeof optionFromCard === "object"
            ? (optionFromCard as Parameters<typeof collectHiddenCardActions>[0]["optionFromCard"])
            : undefined,
      }),
    [optionDetails, optionFromCard],
  );
  const { noteReplyRun, refresh } = entry;
  const inboxEntry = useMemo(
    () => ({
      requestId: readOnly ? "" : entryId,
      messages,
      loading: entry.loading,
      onReplied: (result: { runId: string }) => {
        noteReplyRun(result.runId);
        onChanged();
      },
    }),
    [entry.loading, entryId, messages, noteReplyRun, onChanged, readOnly],
  );

  const answer = useCallback(
    async (choice: string) => {
      if (busy) return;
      setBusy(true);
      setBarError("");
      const res = await api.respond({ requestId: entryId, answer: choice, revision: thread?.revision });
      setBusy(false);
      if (!res.ok) {
        setBarError(
          res.error === "stale_revision" || res.error === "stale_card"
            ? "The question changed. Here is the current one."
            : res.message || "Could not record your decision.",
        );
        void refresh();
        return;
      }
      onChanged();
      void refresh();
    },
    [api, busy, entryId, onChanged, refresh, thread?.revision],
  );

  const dismiss = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    const res = await api.dismiss(entryId);
    setBusy(false);
    if (!res.ok) {
      toast.error(res.message || "Could not dismiss this entry.");
      return;
    }
    onChanged();
    onBack();
    toast(`Dismissed · ${agentName} will be told in 10s`, {
      action: {
        label: "Undo",
        onClick: () => {
          void api.undoDismiss(entryId).then((undone) => {
            if (!undone.ok) toast.error("Dismissal already sent.");
            onChanged();
          });
        },
      },
    });
  }, [agentName, api, busy, entryId, onBack, onChanged]);

  const markUnread = useCallback(async () => {
    const res = await api.markUnread(entryId);
    if (!res.ok) {
      toast.error(res.message || "Could not mark this entry unread.");
      return;
    }
    onChanged();
  }, [api, entryId, onChanged]);

  const explain = useMemo(
    () =>
      offer.canExplain
        ? {
            askedAt: isoMs(request?.explainRequestedAt),
            ask: async () => {
              const result = await explainRequest(entryId, (method, params) => gateway.request(method, params));
              void refresh();
              return result;
            },
          }
        : null,
    [entryId, gateway, offer.canExplain, refresh, request?.explainRequestedAt],
  );

  // An action prompt (12A) runs from here through the bell's lease, as from the list: one window wins it.
  const actions = useOperatorActionRunner({ onOpened: onBack });
  const action = !offer.settled && from !== "others" ? runnableAction(request as Pick<OperatorRequest, "action"> | null) : null;
  const single = action
    ? { label: actionLabel(action), onPress: () => void actions.runAction(request as OperatorRequest).then(onChanged) }
    : offer.isInfo && offer.options.length === 0
      ? { label: "Done", onPress: () => void dismiss() }
      : null;

  const bar = (offer.showBar || action) && from !== "others" ? (
    <AnswerBar
      ask={(typeof request?.question === "string" && request.question.trim()) || subject}
      note={choicesNote(request)}
      options={offer.options}
      recommendation={typeof request?.recommendation === "string" ? request.recommendation : null}
      onAnswer={(choice) => void answer(choice)}
      explain={explain}
      disabled={busy || actions.openingRequestId === entryId}
      error={barError}
      single={single}
    />
  ) : null;

  const header = (
    <EntryHeader
      waiting={waiting}
      history={history}
      agentName={agentName}
      canDismiss={!offer.settled}
      canMarkUnread={!offer.settled && from !== "others"}
      busy={busy}
      onDismiss={() => void dismiss()}
      onMarkUnread={() => void markUnread()}
    />
  );

  if (entry.error && !thread) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
        <p role="alert">{entry.error}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void entry.refresh()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div data-testid="inbox-entry-view" className="flex min-h-0 flex-1 flex-col">
      <ChatModelProvider agentId={agentId || undefined}>
        <AgentRuntimeProvider agentName={agentId} inboxEntry={inboxEntry} presenceSurface={null}>
          <HiddenCardActionsContext.Provider value={hiddenCardActions}>
          <Thread
            compact={form === "phone"}
            agentName={agentId}
            placeholder={`Write to ${agentName}...`}
            leading={header}
            aboveComposer={readOnly ? undefined : bar}
            readOnly={readOnly}
            // An entry is not a chat session: none of the chat's empty texts ever shows in it.
            emptyNotice={null}
            readOnlyNotice={offer.settled ? "This entry is settled." : from === "others" ? "Waiting on someone else. Nothing to answer here." : bar ? "This entry takes a choice, not a reply." : "This entry takes no reply."}
            hideModelControls
            hideVoiceCall
            hideSpeakBack
          />
          </HiddenCardActionsContext.Provider>
        </AgentRuntimeProvider>
      </ChatModelProvider>
      {readOnly ? bar : null}
    </div>
  );
}
