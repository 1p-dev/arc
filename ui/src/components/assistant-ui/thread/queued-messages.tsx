// Queued-message draft handling and the queue panel shown above the composer.

import { useCallback, useRef, useState, type PointerEvent } from "react";
import {
  Clock,
  GripVertical,
  Paperclip,
  Pause,
  Pencil,
  RefreshCw,
  Settings2,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAui, useAuiState } from "@assistant-ui/store";
import { cn } from "@/lib/utils";
import { useChatComposer, useChatIsCompacting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useChatModel } from "@/contexts/ChatModelContext";
import type { QueuedChatMessagePreview } from "@/hooks/useChatSync";
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import { hasVirtualKeyboard } from "@/lib/virtual-keyboard";
import {
  GOES_AFTER_REPLY,
  JOINS_AFTER_COMPACTION,
  JOINS_AT_NEXT_STEP,
  WAITING_FOR_OTHER_CHAT,
} from "@/lib/queue-wait-words";
import type { ComposerQueueWaitReason } from "@/lib/server-composer-queue";
import { canFixDeliveryIssueInChat, formatQueueDeliveryIssue, isRetryUnhelpfulDeliveryIssue } from "@/lib/queue-delivery-issue";
import { useAccountPools } from "@/gateway/accountPools";
import { useEasedHeight } from "./queue-panel-motion";

/**
 * After a send, put the on-screen keyboard away -- and only then. With a real
 * keyboard the operator wants to type the next message straight away, and
 * losing focus also brought the bottom tab bar back up on a narrow layout.
 */
function blurComposerFocus() {
  if (!hasVirtualKeyboard()) return;
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  // The assistant-ui library may refocus the textarea after the composer
  // resets; a deferred blur makes sure the keyboard actually goes.
  {
    requestAnimationFrame(() => {
      if (document.activeElement instanceof HTMLElement && document.activeElement.tagName === "TEXTAREA") {
        document.activeElement.blur();
      }
    });
  }
}

function extractQueuedPreviewText(message: RawChatMessage): string {
  if (typeof message.content === "string") {
    return message.content.trim();
  }
  return message.content
    .filter((block): block is ChatContentBlock => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function countQueuedPreviewAttachments(message: RawChatMessage): number {
  if (!Array.isArray(message.content)) return 0;
  return message.content.filter((block) =>
    block.type === "image" || block.type === "file" || block.type === "audio",
  ).length;
}

function extractQueuedPreviewFileNames(message: RawChatMessage): string[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((b) =>
    (b.type === "image" || b.type === "file" || b.type === "audio") && typeof b.fileName === "string" && b.fileName.trim()
      ? [b.fileName.trim()]
      : [],
  );
}

function describeSessionSettingsPatch(patch: Record<string, unknown>, poolName: string | null): string {
  const changes: string[] = [];
  if (Object.hasOwn(patch, "model")) {
    const model = typeof patch.model === "string" && patch.model.trim()
      ? patch.model.trim()
      : "routed default";
    changes.push(`Model: ${model}`);
  }
  if (typeof patch.thinkingLevel === "string" && patch.thinkingLevel.trim()) {
    changes.push(`Effort: ${patch.thinkingLevel.trim()}`);
  }
  if (typeof patch.fastMode === "boolean") {
    changes.push(`Fast mode: ${patch.fastMode ? "on" : "off"}`);
  }
  if (Object.hasOwn(patch, "poolId")) {
    changes.push(poolName ? `Account pool: ${poolName}` : "Account pool");
  }
  return changes.length > 0 ? changes.join(" · ") : "Update chat settings";
}

/** A waiting change that names an account pool. Its own component, so the pool list is read only while one waits. */
function PoolChangeSummary({ patch, poolId }: { patch: Record<string, unknown>; poolId: string }) {
  const { pools, loading } = useAccountPools();
  const name = pools.find((pool) => pool.id === poolId)?.name ?? (loading ? null : poolId);
  return <>{describeSessionSettingsPatch(patch, name)}</>;
}

export function useQueueComposerDraft() {
  const aui = useAui();
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const { editingQueuedId, updateQueuedMessage, stopEditingQueued } = useChatComposer();

  return useCallback(() => {
    if (composerIsEmpty) return;
    if (editingQueuedId) {
      // Update the existing server-queued item in-place. Keep the edited draft
      // in the composer if the server reports the item already started.
      const text = aui.composer().getState().text;
      void Promise.resolve(updateQueuedMessage(editingQueuedId, text)).then((updated) => {
        stopEditingQueued();
        if (updated) {
          aui.composer().reset();
        }
      });
    } else {
      aui.composer().send();
    }
    blurComposerFocus();
  }, [aui, composerIsEmpty, editingQueuedId, updateQueuedMessage, stopEditingQueued]);
}

/**
 * When a waiting message goes in: at the running reply's next step, once a compaction is done, after the reply when it
 * can't join one, or once another chat frees a command-line model. With none of those in play it shows `idle`. Its own
 * component, so the compaction flag is read only while the queue holds a waiting message.
 */
function WhenItGoesIn({
  waitReason,
  afterReply,
  isRunning,
  files,
  idle,
}: {
  waitReason?: ComposerQueueWaitReason;
  afterReply: boolean;
  isRunning: boolean;
  files: string;
  idle: string;
}) {
  const isCompacting = useChatIsCompacting();
  const words =
    waitReason === "other_chat"
      ? WAITING_FOR_OTHER_CHAT
      : waitReason === "after_reply"
        ? GOES_AFTER_REPLY
        : !isRunning && !isCompacting
          ? null
          : afterReply && isRunning
            ? GOES_AFTER_REPLY
            : isCompacting
              ? JOINS_AFTER_COMPACTION
              : JOINS_AT_NEXT_STEP;
  if (!words) return <>{idle}</>;
  const { label, note } = words;
  return (
    <span title={note}>
      {files ? <span>{files} · </span> : null}
      <span aria-hidden="true">{label}</span>
      <span className="sr-only">{note}</span>
    </span>
  );
}

/**
 * A row the running reply can't take: a settings change, a message that needs a turn of its own, or one the server says it
 * may not take. One that has been read is in the chat already, and the queue goes on past one that failed, so neither
 * holds the others back.
 */
function staysOutOfReply(queued: QueuedChatMessagePreview): boolean {
  if (queued.kind === "session-settings") return true;
  if (queued.agentRead === true || queued.state === "read" || queued.state === "failed") return false;
  if (queued.waitReason !== undefined) return true;
  if (queued.ownTurnStarted === true) return false;
  return queued.ownTurn === true || queued.state === "next_turn";
}

/** The queue above the text box. It opens and closes by its own height, and shows its last rows while it closes. */
export const QueuedMessagesPanel = ({
  insideComposerFrame = false,
}: {
  compact?: boolean;
  insideComposerFrame?: boolean;
}) => {
  const { queuedMessages } = useChatComposer();
  const empty = queuedMessages.length === 0;
  const lastRows = useRef(queuedMessages);
  if (!empty) lastRows.current = queuedMessages;
  const { box, inner, closed } = useEasedHeight(queuedMessages, empty);
  return (
    <div ref={box} {...(empty ? { inert: "" } : {})} className="overflow-hidden">
      <div ref={inner} className="flow-root">
        {closed ? null : <QueuedMessagesRows queuedMessages={lastRows.current} insideComposerFrame={insideComposerFrame} />}
      </div>
    </div>
  );
};

const QueuedMessagesRows = ({
  queuedMessages,
  insideComposerFrame,
}: {
  queuedMessages: QueuedChatMessagePreview[];
  insideComposerFrame: boolean;
}) => {
  const {
    removeQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    isQueuePaused,
    queuePauseReason,
    cliWaitReason = null,
    isQueueReconnecting,
    pauseQueue,
    resumeQueue,
    inboxEntry,
    openHeldChat,
    editingQueuedId,
    startEditingQueued,
  } = useChatComposer();
  const isInboxEntry = inboxEntry === true;
  const { revertQueuedModel } = useChatModel();
  const aui = useAui();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const reconnecting = isQueueReconnecting === true;
  const [dragState, setDragState] = useState<{
    id: string;
    startY: number;
    currentY: number;
    rowHeight: number;
  } | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [pendingEditId, setPendingEditId] = useState<string | null>(null);
  // Messages go in order, so whatever stands behind a row the reply can't take waits for the reply's end too.
  const firstOutside = queuedMessages.findIndex(staysOutOfReply);
  // The chat counts as running while a voice note is prepared, also with no reply there: what waits behind it can't say
  // that it joins one.
  const firstAudio = queuedMessages.findIndex((q) => q.kind === "message" && q.processingKind === "audio");
  const hasClearableMessages = queuedMessages.some((queued) => {
    if (queued.kind !== "message") return false;
    const agentRead = queued.agentRead === true;
    const cancellable = queued.cancellable !== false;
    const pending = queued.pending === true;
    const delivering = queued.status === "delivering";
    return !delivering && !agentRead && cancellable && !pending;
  });
  const isErrorHeld =
    isQueuePaused &&
    !reconnecting &&
    (queuePauseReason === "error" ||
      queuedMessages.some((q) => q.kind === "message" && q.state === "failed" && Boolean(q.deliveryIssue)));
  const heldMessageRows = queuedMessages.filter(
    (q): q is Extract<QueuedChatMessagePreview, { kind: "message" }> =>
      q.kind === "message" && Boolean(q.deliveryIssue),
  );
  const hasFailedAttachment =
    isErrorHeld && heldMessageRows.some((q) => q.attachmentAtFault === true);
  const editableFaultedRow =
    isInboxEntry &&
    hasFailedAttachment &&
    heldMessageRows.every((q) => q.attachmentAtFault === true && q.editable === true)
      ? heldMessageRows[0]
      : undefined;
  const retryUnhelpful =
    isInboxEntry &&
    isErrorHeld &&
    !hasFailedAttachment &&
    heldMessageRows.length > 0 &&
    heldMessageRows.every((q) => isRetryUnhelpfulDeliveryIssue(q.deliveryIssue!));
  const openChatPrimary =
    retryUnhelpful &&
    Boolean(openHeldChat) &&
    heldMessageRows.every((q) => canFixDeliveryIssueInChat(q.deliveryIssue!));

  const doEdit = useCallback((id: string) => {
    const queued = queuedMessages.find((q) => q.id === id);
    if (!queued || queued.kind !== "message") return;
    const text = queued.editText ?? extractQueuedPreviewText(queued.preview) ?? "";
    startEditingQueued(id);
    aui.composer().setText(text);
  }, [queuedMessages, startEditingQueued, aui]);

  const handleEdit = useCallback((id: string) => {
    const composerText = aui.composer().getState().text;
    if (composerText) {
      setPendingEditId(id);
    } else {
      doEdit(id);
    }
  }, [aui, doEdit]);

  const handleClearQueue = () => {
    clearQueuedMessages();
  };

  return (
    <>
    <AlertDialog open={!!pendingEditId} onOpenChange={(open) => { if (!open) setPendingEditId(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Edit queued message</AlertDialogTitle>
          <AlertDialogDescription>
            You have unsent text in the input. Editing this queued message will replace it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (pendingEditId) doEdit(pendingEditId); setPendingEditId(null); }}>
            Continue
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <div className={cn(
      "overflow-hidden bg-muted/25 backdrop-blur-md",
      insideComposerFrame
        ? "border-b border-border/50"
        : "rounded-t-2xl border border-b-0 border-border",
    )}>
      {/* Header row -- paused queue shows explicit Run now and Discard actions; error-held queue highlights the hold */}
      {isQueuePaused && !reconnecting ? (
        <div
          data-paused-queue-header="true"
          data-error-held-queue-header={isErrorHeld ? "true" : undefined}
          className={cn(
            "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-3 py-2 text-xs text-muted-foreground",
            isErrorHeld ? "bg-amber-500/10" : "bg-muted/40",
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isErrorHeld ? (
              <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="whitespace-nowrap font-medium text-foreground tabular-nums">
              {queuedMessages.length} {isErrorHeld ? "held" : "queued"}
            </span>
            <span aria-hidden="true">·</span>
            <span className={cn("whitespace-nowrap", isErrorHeld && "font-medium text-amber-700 dark:text-amber-300")}>
              {isErrorHeld ? "Couldn’t send" : "Paused"}
            </span>
            <span
              className="hidden whitespace-nowrap text-[11px] text-muted-foreground/75 sm:inline"
              title="Your queued messages are kept on the server: they go out in order even if you close this page."
            >
              · Kept on the server
            </span>
          </div>
          <div className="flex items-center gap-1.5 max-sm:w-full">
            {hasFailedAttachment && !editableFaultedRow ? (
              <>
                <Button
                  type="button"
                  variant="default"
                  onClick={handleClearQueue}
                  disabled={!hasClearableMessages}
                  className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
                >
                  Discard
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => resumeQueue()}
                  className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
                >
                  Try again
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant={retryUnhelpful && !openChatPrimary ? "outline" : "default"}
                  onClick={() =>
                    editableFaultedRow
                      ? handleEdit(editableFaultedRow.id)
                      : openChatPrimary && openHeldChat
                        ? openHeldChat()
                        : resumeQueue()
                  }
                  className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
                >
                  {editableFaultedRow ? "Edit" : openChatPrimary ? "Open chat" : isErrorHeld ? "Try again" : "Run now"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleClearQueue}
                  disabled={!hasClearableMessages}
                  className="h-11 px-4 text-xs hover:text-destructive sm:h-8 sm:px-3 max-sm:flex-1"
                >
                  Discard
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2 py-1 text-[11px] text-muted-foreground leading-none border-b border-border bg-muted/40">
          {reconnecting ? <RefreshCw className="h-3 w-3" aria-hidden="true" /> : <Clock className="h-3 w-3" aria-hidden="true" />}
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="whitespace-nowrap">{queuedMessages.length} queued</span>
            {reconnecting && (
              <span className="inline-flex items-center gap-0.5 text-[10px] whitespace-nowrap">
                <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
                Reconnecting
              </span>
            )}
          </div>
          {/* Said once, here: the queue lives on the server, so leaving the page loses nothing. */}
          <div className="min-w-0 text-right">
            {/* Its grid cell stays on narrow screens, so the buttons keep their columns; only the words go. */}
            <span
              className="hidden whitespace-nowrap text-[10px] text-muted-foreground/70 sm:inline"
              title="Your queued messages are kept on the server: they go out in order even if you close this page."
            >
              Kept on the server
            </span>
          </div>
          {reconnecting ? (
            <button
              type="button"
              disabled
              className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground pointer-events-none opacity-50"
              title="Reconnecting"
              aria-label="Reconnecting"
            >
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          ) : isInboxEntry ? (
            <span aria-hidden="true" />
          ) : (
            <button
              type="button"
              onClick={pauseQueue}
              className="inline-flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-accent"
              title="Pause queue"
            >
              <Pause className="h-2.5 w-2.5" />
            </button>
          )}
          <button
            type="button"
            onClick={handleClearQueue}
            disabled={!hasClearableMessages}
            className={cn(
              "inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
              !hasClearableMessages && "pointer-events-none opacity-35",
            )}
            title={hasClearableMessages ? "Clear queued messages" : "No queued messages to clear"}
          >
            <Trash2 className="h-2.5 w-2.5" />
          </button>
        </div>
      )}
      {/* Queue items */}
      <div className="relative">
      {queuedMessages.map((queued, index) => {
        const isSettingsChange = queued.kind === "session-settings";
        const text = queued.kind === "message" ? extractQueuedPreviewText(queued.preview) : "";
        const attachments = queued.kind === "message"
          ? countQueuedPreviewAttachments(queued.preview)
          : 0;
        const fileNames = queued.kind === "message" ? extractQueuedPreviewFileNames(queued.preview) : [];
        const summary = isSettingsChange
          ? typeof queued.patch.poolId === "string"
            ? <PoolChangeSummary patch={queued.patch} poolId={queued.patch.poolId} />
            : describeSessionSettingsPatch(queued.patch, "Inherit")
          : text
            ? text.split(/\r?\n/, 1)[0]?.trim() || text
            : "Attachment-only message";
        const deliveryIssue = queued.deliveryIssue;
        const attachmentAtFault = queued.kind === "message" && queued.attachmentAtFault === true;
        const itemState = queued.kind === "message" ? queued.state : undefined;
        const isEditable = queued.kind === "message"
          ? (queued.editable !== undefined ? queued.editable : queued.status !== "delivering")
          : false;
        const formattedDeliveryIssue = deliveryIssue
          ? formatQueueDeliveryIssue(
              deliveryIssue,
              attachmentAtFault,
              isInboxEntry && isEditable,
              isInboxEntry && Boolean(openHeldChat),
            )
          : undefined;
        const cancellable = queued.kind === "message" && queued.cancellable === true;
        // Past the last point a delivering message can be taken back: the
        // running turn has read it (the runtime said so when Remove asked).
        const agentRead = queued.kind === "message" && (queued.agentRead === true || itemState === "read");
        const isProcessingAudio =
          queued.kind === "message" && queued.processingKind === "audio";
        const ownTurnStarted = queued.kind === "message" && queued.ownTurnStarted === true;
        // Shown the moment it is sent, before the server lists it: nothing to edit, move or remove yet.
        const isPending = queued.kind === "message" && queued.pending === true;
        // A waiting message says when it goes in. A paused queue's rows say nothing, unless the reply already has them.
        const waits =
          queued.kind === "message" &&
          !isPending &&
          !agentRead &&
          !deliveryIssue &&
          !isProcessingAudio &&
          (firstAudio < 0 || index < firstAudio) &&
          (queued.status === "delivering" || (!isQueuePaused && itemState !== "paused" && itemState !== "failed"));
        const rowWaitReason: ComposerQueueWaitReason | undefined =
          queued.kind !== "message"
            ? undefined
            : queued.waitReason ??
              (cliWaitReason === "other_chat" &&
              (itemState === undefined ||
                itemState === "queued" ||
                itemState === "next_turn" ||
                itemState === "delivering")
                ? "other_chat"
                : cliWaitReason === "after_reply" &&
                    queued.status !== "delivering" &&
                    (itemState === undefined || itemState === "queued" || itemState === "next_turn")
                  ? "after_reply"
                  : undefined);
        // One message couldn't be sent and the queue goes on without it, so the way to retry stands on its own row. A
        // queue that stands still has it in the header.
        const heldAlone = Boolean(deliveryIssue) && itemState === "failed" && !isQueuePaused;
        const fileCount = attachments > 0 ? `${attachments} file${attachments === 1 ? "" : "s"}` : "";
        const isDragging = dragState?.id === queued.id;

        // Compute visual offset for non-dragged items that need to shift
        let shiftY = 0;
        if (dragState && !isDragging) {
          const dragIdx = queuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(queuedMessages.length - 1, dragIdx + deltaRows));
          // Items between dragIdx and targetIdx shift to fill the gap
          if (dragIdx < targetIdx && index > dragIdx && index <= targetIdx) {
            shiftY = -dragState.rowHeight;
          } else if (dragIdx > targetIdx && index < dragIdx && index >= targetIdx) {
            shiftY = dragState.rowHeight;
          }
        }

        const handleGripPointerDown = (event: PointerEvent<HTMLDivElement>) => {
          event.stopPropagation();
          event.preventDefault();
          const el = rowRefs.current.get(queued.id);
          const h = el?.getBoundingClientRect().height ?? 28;
          (event.target as HTMLElement).setPointerCapture(event.pointerId);
          setDragState({ id: queued.id, startY: event.clientY, currentY: event.clientY, rowHeight: h });
        };
        const handleGripPointerMove = (event: PointerEvent<HTMLDivElement>) => {
          if (!dragState || dragState.id !== queued.id) return;
          setDragState((prev) => prev ? { ...prev, currentY: event.clientY } : null);
        };
        const handleGripPointerUp = () => {
          if (!dragState || dragState.id !== queued.id) return;
          const dragIdx = queuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(queuedMessages.length - 1, dragIdx + deltaRows));
          if (targetIdx !== dragIdx) {
            moveQueuedMessage(queued.id, queuedMessages[targetIdx]!.id);
          }
          setDragState(null);
        };

        return (
          <div
            key={queued.id}
            ref={(el) => { if (el) rowRefs.current.set(queued.id, el); else rowRefs.current.delete(queued.id); }}
            style={{
              transform: isDragging
                ? `translateY(${dragState.currentY - dragState.startY}px)`
                : `translateY(${shiftY}px)`,
              transition: isDragging ? "none" : "transform 150ms ease",
              zIndex: isDragging ? 10 : 1,
              position: "relative",
            }}
            className={cn(
              "grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2",
              deliveryIssue ? "py-1.5 bg-amber-500/5" : "py-0.5",
              index > 0 && "border-t border-border/50",
              editingQueuedId === queued.id && "bg-primary/10 ring-1 ring-inset ring-primary/30",
              isDragging && "bg-accent/60 shadow-sm rounded",
            )}
          >
            <div
              className={cn(
                "flex items-center justify-center text-muted-foreground/50 cursor-grab active:cursor-grabbing touch-none",
                isDragging && "cursor-grabbing",
                (!isEditable || isSettingsChange) && "pointer-events-none cursor-default",
                !isEditable && !isSettingsChange && !deliveryIssue && "opacity-30",
              )}
              title={isSettingsChange
                ? "Applies at the next turn boundary"
                : formattedDeliveryIssue
                  ? formattedDeliveryIssue
                : isPending
                  ? "Sending…"
                : !isEditable
                  ? isProcessingAudio
                    ? "Processing audio attachment"
                    : "Delivering into the current run"
                  : "Drag to reorder"}
              onPointerDown={!isEditable || isSettingsChange ? undefined : handleGripPointerDown}
              onPointerMove={!isEditable || isSettingsChange ? undefined : handleGripPointerMove}
              onPointerUp={!isEditable || isSettingsChange ? undefined : handleGripPointerUp}
              onPointerCancel={() => setDragState(null)}
            >
              {isSettingsChange
                ? <Settings2 className="h-3 w-3 text-primary/70" />
                : deliveryIssue
                  ? <TriangleAlert className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
                : <GripVertical className="h-3 w-3" />}
            </div>
            <div className="min-w-0 py-0.5">
              <p className={cn(
                "truncate text-xs text-foreground/80",
                isSettingsChange && "font-medium text-primary/90",
              )}>{summary}</p>
              {fileNames.length > 0 && (Boolean(deliveryIssue) || !isRunning) && (
                <p className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                  <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{fileNames.join(", ")}</span>
                </p>
              )}
              {formattedDeliveryIssue && (
                <p
                  className="mt-0.5 text-[11px] leading-snug text-amber-700 dark:text-amber-300"
                  role="status"
                >
                  {formattedDeliveryIssue}
                </p>
              )}
            </div>
            <div
              className={cn(
                "text-right text-[10px] text-muted-foreground max-sm:max-w-[8rem]",
                deliveryIssue && "font-medium text-amber-700 dark:text-amber-300",
              )}
              title={formattedDeliveryIssue}
              role={isProcessingAudio ? "status" : undefined}
              aria-live={isProcessingAudio ? "polite" : undefined}
            >
              {agentRead
                ? "Read"
                : isProcessingAudio
                  ? "Processing audio…"
                  : deliveryIssue
                    ? queued.status === "delivering"
                      ? "Delivering…"
                      : heldAlone
                        ? (
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => resumeQueue(queued.id)}
                            disabled={reconnecting}
                            className="h-11 px-3 text-xs text-foreground sm:h-6 sm:px-2 sm:text-[11px]"
                          >
                            Try again
                          </Button>
                        )
                        : "Held"
                    : ownTurnStarted && rowWaitReason === undefined
                      ? "Delivering…"
                      : waits
                        ? <WhenItGoesIn
                            waitReason={rowWaitReason}
                            afterReply={firstOutside >= 0 && index >= firstOutside && itemState !== "steered"}
                            isRunning={isRunning}
                            files={fileCount}
                            idle={queued.status === "delivering" ? "Delivering…" : fileCount}
                          />
                        : queued.status === "applying"
                          ? "Applying…"
                          : isSettingsChange
                            ? isRunning ? "After this turn" : "Next turn"
                            : fileCount}
            </div>
            {isSettingsChange ? (
              <>
                {/* No EDIT for a settings change: changing it means picking
                    again in the model menu, not typing here. */}
                <span aria-hidden="true" />
                {/* But it MUST be removable. This slot was a second empty
                    spacer, so a queued model switch could be created and never
                    retracted -- the operator queued one on an idle chat and had
                    no way out of it. Nothing has been sent, so retracting is
                    local; only a change already applying is past the point of
                    recall. */}
                <button
                  type="button"
                  onClick={() => {
                    removeQueuedMessage(queued.id);
                    // Retracting the row must retract its VISIBLE effect too.
                    // `selectModel` sets the picker optimistically, so without
                    // this the change vanishes from the queue while the
                    // discarded model stays ticked in the menu -- the operator
                    // reported exactly that.
                    revertQueuedModel();
                  }}
                  disabled={queued.status === "applying"}
                  className={cn(
                    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/50 transition-colors hover:bg-accent hover:text-foreground",
                    queued.status === "applying" && "pointer-events-none opacity-40",
                  )}
                  title={
                    queued.status === "applying"
                      ? "Already applying"
                      : "Remove this change"
                  }
                  aria-label="Remove queued model change"
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            ) : (
              <>
                {!isEditable && isInboxEntry ? (
                  <span aria-hidden="true" />
                ) : (
                  <button
                    type="button"
                    onClick={() => handleEdit(queued.id)}
                    disabled={!isEditable}
                    className={cn(
                      "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground",
                      editingQueuedId === queued.id
                        ? "text-primary"
                        : isEditable
                          ? "text-foreground/75"
                          : "pointer-events-none text-muted-foreground/50 opacity-40",
                    )}
                    title={isPending
                      ? "Sending…"
                      : !isEditable
                      ? deliveryIssue
                        ? attachmentAtFault
                          ? "Discard to send again with a different file"
                          : "Couldn’t be edited while held"
                        : "Already delivering into the current run"
                      : "Edit"}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
                {/* A delivering message stays removable until the agent
                    reads it: the runtime takes it off the running turn's
                    queue up to the next tool-call seam, and says when it is
                    too late rather than pretending (#20). */}
                <button
                  type="button"
                  onClick={() => removeQueuedMessage(queued.id)}
                  disabled={agentRead || isPending}
                  className={cn(
                    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground",
                    agentRead || isPending
                      ? "pointer-events-none text-muted-foreground/50 opacity-40"
                      : "text-foreground/75",
                  )}
                  title={isPending
                    ? "Sending…"
                    : queued.status === "delivering"
                    ? agentRead
                      ? "The agent has already read this"
                      : isProcessingAudio && cancellable
                        ? "Cancel attachment processing"
                        : "Remove before the agent reads it"
                    : heldAlone
                      ? "Discard"
                      : "Remove"}
                >
                  <X className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        );
      })}
      </div>
    </div>
    </>
  );
};
