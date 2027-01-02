/**
 * One Inbox entry, in the area under the Inbox's top bar (panel, page or phone sheet). The entry is one card
 * (InboxEntryCard): who asks, the title once, the description and body in full, each choice with its own effect, an
 * edit shown as an edit. Before any reply there is no conversation, and the real composer sits right under the card.
 * Once there is one, a "Conversation" line follows the card and the real Thread holds the replies, with the composer
 * under them. A reply never changes the card. Settled, the card shows the outcome and the conversation folds.
 *
 * Every send from here answers this entry: the runtime's entry mode (AgentRuntimeProvider `inboxEntry`) routes the
 * composer, dictation, attachments, voice notes and card presses to `operator.replyToRequest` and nowhere else. An
 * entry the operator can't reply to gets no sender, so nothing it shows can send.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import Thread from "@/components/assistant-ui/thread";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import { useInboxApi } from "@/gateway/inboxApi";
import { explainRequest } from "@/lib/operator-explain";
import { isFromArc, isInfoEntry, NON_WITHDRAWAL_CANCEL_REASONS, normalizePriority, normalizeUrgency, senderOf, waitingDeadlineMs, type InboxRequest } from "@/lib/inbox/inbox-model";
import { answeredRunIds, closedEntryNotice, entryCardOf, entryOfferOf, entryRowOf, entryThreadRows, entryTimeLabel, isEntrySettled } from "@/lib/inbox/inbox-entry-thread";
import { useAgentList } from "@/monitors/hooks";
import { useInboxEntry } from "@/lib/inbox/useInboxEntry";
import { closeInbox } from "@/lib/inbox/inbox-open";
import { runnableAction, useOperatorActionRunner } from "@/hooks/useOperatorActionRunner";
import type { OperatorRequest, OperatorRequestAction } from "@/gateway/jobsApi";
import { InboxEntryCard, InboxEntryLeading } from "./InboxEntryCard";
import type { InboxAvatar } from "./InboxParts";
import { useInboxSourcesOptional } from "./inbox-sources-context";
import { HiddenCardActionsContext, collectHiddenCardActions } from "@/components/ui-cards/chat/lifted-actions";
import { PictureFrameContext } from "@/components/assistant-ui/thread/contexts";
import { useIsMobile } from "@/hooks/use-mobile";
import { ENTRY_REPLY_PICTURES } from "./inbox-pictures";
import type { InboxEntryViewProps } from "./inbox-entry-seam";

/** An action prompt's button: its own label, else what it does. */
function actionLabel(action: OperatorRequestAction): string {
  if (action.label?.trim()) return action.label.trim();
  if (action.kind === "open_chat") return "Open the chat";
  if (action.kind === "site_assist") return "Open Help";
  if (action.kind === "open_path") return "Open the page";
  return "Restore my settings";
}

/**
 * What he was writing when the entry was closed elsewhere: kept on screen under the read-only notice, with Copy, since
 * a closed entry takes no reply and nothing he typed may vanish (Frank, 17 Dec 2026).
 */
function UnsentWords({ notice, words }: { notice: string; words: string }) {
  const copy = () => {
    const done = navigator.clipboard?.writeText(words);
    if (!done) {
      toast.error("Could not copy. Select the words and copy them.");
      return;
    }
    void done.then(
      () => toast("Copied"),
      () => toast.error("Could not copy. Select the words and copy them."),
    );
  };
  return (
    <div className="flex flex-col gap-2">
      <span>{notice}</span>
      <div data-testid="inbox-entry-unsent" className="rounded-xl bg-muted px-3 py-2 text-left text-sm text-foreground">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">Your unsent words:</span>
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={copy}>
            Copy
          </Button>
        </div>
        <p className="whitespace-pre-wrap break-words">{words}</p>
      </div>
    </div>
  );
}

function isoMs(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function revisionOf(req: InboxRequest | null | undefined): number {
  return typeof req?.revision === "number" && Number.isFinite(req.revision) ? req.revision : 0;
}

function isRowAheadOfThread(rowReq: InboxRequest | null, threadReq: InboxRequest | null, threadRev?: number): boolean {
  if (!rowReq || !threadReq) return false;
  const rRev = revisionOf(rowReq);
  const tRev = Math.max(revisionOf(threadReq), typeof threadRev === "number" && Number.isFinite(threadRev) ? threadRev : 0);
  if (rRev > tRev) return true;
  if (rRev === tRev) {
    const rUp = isoMs(rowReq.updatedAt);
    const tUp = isoMs(threadReq.updatedAt);
    if (rUp !== null && tUp !== null && rUp > tUp) return true;
  }
  return false;
}

export function InboxEntryView({ entryId, allProjects, from, row, form, onBack, onChanged, onTitle, onSettled }: InboxEntryViewProps) {
  const gateway = useGateway();
  const api = useInboxApi();
  const sources = useInboxSourcesOptional();
  const entry = useInboxEntry({ entryId, allProjects, onRead: onChanged });
  const thread = entry.thread;
  const threadRequest = (thread?.request ?? null) as InboxRequest | null;
  const rowRequest = (row?.raw ?? null) as InboxRequest | null;
  const rowAhead = isRowAheadOfThread(rowRequest, threadRequest, thread?.revision);
  const request = (rowAhead ? rowRequest : (threadRequest ?? rowRequest)) as InboxRequest | null;
  const offer = entryOfferOf(thread, request);
  const { waiting, history } = entryRowOf(thread, row);
  const [busy, setBusy] = useState(false);
  const [barError, setBarError] = useState("");

  // Settled while open, by his press or elsewhere (another device, the agent closing it): the Inbox moves on to the
  // next entry (Frank, 17 Dec 2026). Only an entry this view has read as still waiting counts, so one opened already
  // settled stays put, and it fires once.
  // Closed elsewhere while he has words in the composer: stay, so nothing he typed vanishes with a move he didn't make
  // (Frank, 17 Dec 2026, on text disappearing); he moves on himself. His own presses always move on.
  const serverSettled = thread ? isEntrySettled(thread.request as InboxRequest | null) : null;
  const [openedWaiting, setOpenedWaiting] = useState(() => Boolean(rowRequest && !isEntrySettled(rowRequest)));
  if (serverSettled === false && !openedWaiting) setOpenedWaiting(true);
  const readNotice =
    request?.status === "cancelled" &&
    typeof request.cancelReason === "string" &&
    request.cancelReason !== "action_opened" &&
    NON_WITHDRAWAL_CANCEL_REASONS.includes(request.cancelReason) &&
    !(Array.isArray(thread?.heldReplies) && thread.heldReplies.length > 0);
  // A show-once notice settled on read while open here keeps its open card until he moves on (no jump, no auto-close).
  const readHere = openedWaiting && request?.status === "cancelled" && request?.cancelReason === "notice_read";
  const effectiveSettled = offer.settled && !readHere;
  const sawWaiting = useRef(false);
  const settledFired = useRef(false);
  const ownPress = useRef(false);
  const settleHolds = useRef(0);
  const [unsent, setUnsent] = useState("");
  const draft = useRef("");
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  useEffect(() => {
    if (serverSettled === false) sawWaiting.current = true;
    if (serverSettled === true && !readHere && sawWaiting.current && !settledFired.current) {
      settledFired.current = true;
      if (settleHolds.current > 0) return;
      if (!ownPress.current && draft.current.trim()) {
        // The composer gives way to the read-only notice: his words stay on screen under it, to copy.
        setUnsent(draft.current);
        return;
      }
      settledRef.current?.();
    }
  }, [readHere, serverSettled]);

  // The title is drawn once, in the card; the top bar says where you are.
  useEffect(() => {
    onTitle("Inbox");
  }, [onTitle]);

  const sender = request ? senderOf(request) : null;
  const roster = useAgentList();
  const senderAgentId = sender?.agentId || "";
  const senderAgent = senderAgentId ? roster.find((candidate) => candidate.id === senderAgentId) : undefined;
  const senderRosterName = senderAgent?.name?.trim();
  const senderName =
    (senderRosterName && senderRosterName !== senderAgentId ? senderRosterName : undefined) ??
    sender?.name ??
    senderRosterName ??
    "Agent";
  const senderAvatar: InboxAvatar | undefined = senderAgentId
    ? { id: senderAgentId, name: senderName, identity: senderAgent?.identity ?? null }
    : undefined;
  // Who gets replies and dismissal notices: the entry's reply target (e.g. a flow's owner agent), else the sender.
  const replyAgentId = thread?.replyTarget?.agentId || senderAgentId;
  const replyAgentName = thread?.replyTarget?.agentName?.trim() || senderName;
  const conversationLabel =
    request?.source?.kind === "flow" && thread?.replyTarget?.agentName?.trim()
      ? `Conversation with ${thread.replyTarget.agentName.trim()}`
      : "Conversation";
  // Waiting on others is read-only, and so is an entry with no one to reply to: neither has a sender.
  const readOnly = from === "others" || !offer.canReply;
  const [conversationOpen, setConversationOpen] = useState(false);
  const allMessages = useMemo(() => entryThreadRows(thread), [thread]);
  const answeredRuns = useMemo(() => answeredRunIds(thread), [thread]);
  // A settled entry's conversation is folded behind its count until opened.
  const folded = offer.settled && allMessages.length > 0 && !conversationOpen;
  const messages = useMemo(() => (folded ? [] : allMessages), [allMessages, folded]);
  const card = useMemo(() => entryCardOf(thread, request), [thread, request]);
  // A card action the entry lifted into its choices shows there only, never also in the body's card.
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
  const { keepUnread, noteReplyRun, refresh } = entry;
  // If the list row already carries a newer revision than the open entry's thread read (e.g. an update arrived while
  // the entry's own event was dropped or still debouncing), refresh the thread once so it catches up.
  const refreshedRowVersion = useRef("");
  const rowVersionKey = rowAhead ? `${revisionOf(rowRequest)}:${String(rowRequest?.updatedAt ?? "")}` : "";
  useEffect(() => {
    if (!rowAhead || !rowVersionKey || refreshedRowVersion.current === rowVersionKey) return;
    refreshedRowVersion.current = rowVersionKey;
    void refresh();
  }, [refresh, rowAhead, rowVersionKey]);
  // The chat's working sign while the agent works on a reply sent here. A settled or read-only entry shows none: its
  // conversation is closed to new replies.
  const working = readOnly || offer.settled ? null : entry.replyWork;
  const heldReplies = from === "others" ? undefined : thread?.heldReplies;
  const openChat = sources?.openChat;
  const requestProjectId = request?.projectId ?? undefined;
  const inboxEntry = useMemo(
    () => ({
      requestId: readOnly ? "" : entryId,
      heldRequestId: from === "others" ? "" : entryId,
      messages,
      answeredRuns,
      loading: entry.loading,
      working,
      heldReplies,
      onHeldChange: () => {
        void refresh();
        onChanged();
      },
      ...(openChat ? { onOpenChat: (sessionKey: string) => openChat(sessionKey, requestProjectId) } : {}),
      onReplied: (result: { runId: string; sessionKey?: string }) => {
        noteReplyRun(result.runId, result.sessionKey);
        onChanged();
      },
      // Only the live composer's words count: the read-only one a settle puts in its place has none of his.
      ...(readOnly
        ? {}
        : {
            onDraft: (text: string) => {
              draft.current = text;
            },
          }),
    }),
    [answeredRuns, entry.loading, entryId, from, heldReplies, messages, noteReplyRun, onChanged, openChat, readOnly, refresh, requestProjectId, working],
  );

  const answer = useCallback(
    async (choice: string) => {
      if (busy) return;
      setBusy(true);
      setBarError("");
      ownPress.current = true;
      const res = await api.respond({ requestId: entryId, answer: choice, revision: thread?.revision });
      setBusy(false);
      if (!res.ok) {
        ownPress.current = false;
        setBarError(
          res.error === "stale_revision" || res.error === "stale_card"
            ? "The question changed. Here is the current one."
            : res.message || "Could not record your decision.",
        );
        void refresh();
        return;
      }
      const outcome = typeof res.payload?.request?.outcome === "string" ? res.payload.request.outcome.trim() : "";
      if (outcome) toast(outcome, { duration: 12_000 });
      onChanged();
      void refresh();
    },
    [api, busy, entryId, onChanged, refresh, thread?.revision],
  );

  const dismiss = useCallback(async () => {
    if (busy) return;
    const moveOn = () => {
      onChanged();
      settledFired.current = true;
      if (onSettled) onSettled();
      else onBack();
    };
    if (readNotice) {
      keepUnread(false);
      if (request?.unread) await api.markRead(entryId);
      moveOn();
      return;
    }
    setBusy(true);
    const res = await api.dismiss(entryId);
    setBusy(false);
    if (!res.ok) {
      if (res.error === "already_cancelled" && offer.isInfo) moveOn();
      else toast.error(res.message || "Could not dismiss this entry.");
      return;
    }
    moveOn();
    toast(replyAgentId ? `Dismissed · ${replyAgentName} will be told in 10s` : "Dismissed", {
      action: {
        label: "Undo",
        onClick: () => {
          void api.undoDismiss(entryId).then((undone) => {
            if (!undone.ok) toast.error(replyAgentId ? "Dismissal already sent." : "Could not undo.");
            onChanged();
          });
        },
      },
    });
  }, [api, busy, entryId, keepUnread, offer.isInfo, onBack, onChanged, onSettled, readNotice, replyAgentId, replyAgentName, request?.unread]);

  const markUnread = useCallback(async () => {
    // Before the server is asked, so a reply that lands meanwhile does not read it again.
    keepUnread(true);
    const res = await api.markUnread(entryId);
    if (!res.ok) {
      keepUnread(false);
      toast.error(res.message || "Could not mark this entry unread.");
      return;
    }
    onChanged();
  }, [api, entryId, keepUnread, onChanged]);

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

  const onActionOpened = useCallback(() => {
    // Never pop history (`onBack` races with navigation and closes Help's mobile drawer); stay put when Help settles this entry.
    settledFired.current = true;
    if (form !== "page") closeInbox();
  }, [form]);
  // An action prompt (12A) runs from here through the bell's lease, including an unused button on a read notice in History.
  const actions = useOperatorActionRunner({ onOpened: onActionOpened });
  const canRunAction = (!effectiveSettled || (request?.status === "cancelled" && request?.cancelReason === "notice_read")) && from !== "others";
  const action = canRunAction ? runnableAction(request as Pick<OperatorRequest, "action"> | null) : null;
  const single = action
    ? {
        label: actionLabel(action),
        onPress: () => {
          keepUnread(false);
          if (sources) void sources.markEntryRead(request as OperatorRequest);
          else void api.markRead(entryId).then((res) => { if (res.ok) onChanged(); });
          const holdsSettle = action.kind !== "restore_settings";
          if (holdsSettle) settleHolds.current += 1;
          void actions.runAction(request as OperatorRequest).then(() => {
            if (holdsSettle && !settledFired.current) settleHolds.current = Math.max(0, settleHolds.current - 1);
            onChanged();
            if (action.kind === "restore_settings") void refresh();
          });
        },
      }
    : null;
  const decides = (offer.showBar || Boolean(action)) && from !== "others";

  const compact = form === "phone";
  // The phone (its /inbox/<id> page and the tray's sheet) keeps its own reply box, flat with a top hairline.
  const phone = useIsMobile();
  // On the desktop page the entry sits left-aligned beside the list; in the modal (and on a phone) it centres.
  const entryAlign: "left" | "center" = form === "page" && !phone ? "left" : "center";
  const now = Date.now();
  const urgency = request ? normalizeUrgency(request.urgency) : waiting?.urgency;
  const isInfo = request ? isInfoEntry(request) : waiting?.isInfo;
  const hasChoicesOrAction =
    offer.options.length > 0 || Boolean(runnableAction(request as Pick<OperatorRequest, "action"> | null));
  const isArcNotice =
    Boolean(isInfo) && isFromArc(request) && !hasChoicesOrAction && !replyAgentId && !thread?.replyTarget;
  const priority = request ? normalizePriority(request, urgency ?? "normal", Boolean(isInfo)) : waiting?.priority;
  const dueMs = waitingDeadlineMs(waiting, now);
  const cardNode = (
    <InboxEntryCard
      card={card}
      who={{ name: senderName, avatar: senderAvatar, project: (waiting ?? history)?.project ?? "" }}
      marks={{
        due: dueMs !== null ? `${dueMs <= now ? "Was due" : "Due"} ${entryTimeLabel(dueMs, now)}` : undefined,
        urgency,
        priority,
        isInfo,
        tags: (waiting ?? history)?.freeTags ?? [],
        urgentReason:
          waiting?.urgentReason ??
          (!effectiveSettled && urgency === "urgent" && typeof request?.reason === "string"
            ? request.reason.trim()
            : undefined),
      }}
      times={{
        asked: card.askedMs !== null ? `${isArcNotice ? "Sent" : "Asked"} ${entryTimeLabel(card.askedMs, now)}` : "",
        updated: card.updated?.ms ? `Updated ${entryTimeLabel(card.updated.ms, now)}` : undefined,
      }}
      outcome={effectiveSettled && history ? { kind: history.outcomeKind, label: history.outcomeLabel, summary: history.outcomeSummary } : null}
      decide={
        (decides && !effectiveSettled) || Boolean(single)
          ? {
              onAnswer: (choice) => void answer(choice),
              explain,
              single,
              busy: busy || actions.openingRequestId === entryId,
              error: barError,
            }
          : null
      }
      canDismiss={!effectiveSettled || (from === "waiting" && readNotice)}
      canMarkUnread={!effectiveSettled && from !== "others"}
      onDismiss={() => void dismiss()}
      onMarkUnread={() => void markUnread()}
      compact={compact}
      phone={phone}
      align={entryAlign}
    />
  );
  // Before anything is said: the entry alone at the top, with the composer in the same column below. After: the entry,
  // then the conversation's line, then the replies (Thread shows one or the other by whether it has rows).
  const beforeReply = (
    <InboxEntryLeading
      conversation={folded ? "folded" : "none"}
      conversationLabel={conversationLabel}
      messages={allMessages.length}
      onToggle={() => setConversationOpen(true)}
      compact={compact}
      align={entryAlign}
    >
      {cardNode}
    </InboxEntryLeading>
  );
  const withReplies = (
    <InboxEntryLeading
      conversation="open"
      conversationLabel={conversationLabel}
      messages={allMessages.length}
      compact={compact}
      align={entryAlign}
    >
      {cardNode}
    </InboxEntryLeading>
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
      <ChatModelProvider agentId={replyAgentId || undefined}>
        <AgentRuntimeProvider agentName={replyAgentId} inboxEntry={inboxEntry} presenceSurface={null}>
          <HiddenCardActionsContext.Provider value={hiddenCardActions}>
            {/* Pictures in the conversation are thumbnails; the card's own are capped by the card (Inbox only). */}
            <PictureFrameContext.Provider value={ENTRY_REPLY_PICTURES}>
            <Thread
              compact={compact}
              agentName={replyAgentId}
              placeholder={`Ask ${replyAgentName} about this...`}
              // An entry is not a chat session: none of the chat's empty texts ever shows in it, and it always starts
              // at the top rather than floating vertically centred.
              emptyNotice={beforeReply}
              leading={withReplies}
              readOnly={readOnly}
              readOnlyNotice={
                effectiveSettled && unsent.trim() ? (
                  <UnsentWords notice="This entry was closed while you were writing." words={unsent} />
                ) : effectiveSettled ? (
                  // An information entry already says "Information · Nothing to answer" in its outcome row: no extra footer line.
                  offer.isInfo ? null : closedEntryNotice(history?.outcomeKind)
                ) : from === "others" ? (
                  "Waiting on someone else. Nothing to answer here."
                ) : isArcNotice ? (
                  "This is a notice from Arc, so there's nothing to reply to."
                ) : decides ? (
                  "This entry takes a choice, not a reply."
                ) : (
                  "This entry takes no reply."
                )
              }
              hideModelControls
              hideVoiceCall
              hideSpeakBack
              hideQuickActions
              // The entry is what is read first: an entry with replies opens on it, not scrolled down to its last reply.
              openAtTop
              entrySheet
              entryAlign={entryAlign}
            />
            </PictureFrameContext.Provider>
          </HiddenCardActionsContext.Provider>
        </AgentRuntimeProvider>
      </ChatModelProvider>
    </div>
  );
}
