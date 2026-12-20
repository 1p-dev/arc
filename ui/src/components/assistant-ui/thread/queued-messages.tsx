// Queued-message draft handling and the queue panel shown above the composer.

import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { toast } from "sonner";
import {
  Clock,
  GripVertical,
  Pause,
  Pencil,
  RefreshCw,
  Settings2,
  Square,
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
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import { hasVirtualKeyboard } from "@/lib/virtual-keyboard";
import { WAITING_ITS_TURN } from "@/lib/queue-wait-words";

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

function describeSessionSettingsPatch(patch: Record<string, unknown>): string {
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
  return changes.length > 0 ? changes.join(" · ") : "Update chat settings";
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
 * Why the queue waits while a reply runs: the chat tidying its memory (compacting) first, or the reply itself. Its own
 * component, so the compaction flag is read only while the queue shows a waiting state.
 */
function QueueWaitReason() {
  const isCompacting = useChatIsCompacting();
  return <>{isCompacting ? "Tidying memory first" : "Waiting for this reply"}</>;
}

const DISCARD_UNDO_MS = 5_000;

export const QueuedMessagesPanel = ({
  insideComposerFrame = false,
}: {
  compact?: boolean;
  insideComposerFrame?: boolean;
}) => {
  const {
    sessionKey,
    queuedMessages,
    removeQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    isQueuePaused,
    isQueueReconnecting,
    pauseQueue,
    resumeQueue,
    editingQueuedId,
    startEditingQueued,
  } = useChatComposer();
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
  const [pendingDiscardIds, setPendingDiscardIds] = useState<ReadonlySet<string> | null>(null);
  const pendingDiscardRef = useRef<{
    ids: ReadonlySet<string>;
    timer: ReturnType<typeof setTimeout>;
    toastId: string | number;
    settled: boolean;
    flush: () => void;
  } | null>(null);
  const queuedMessagesRef = useRef(queuedMessages);
  queuedMessagesRef.current = queuedMessages;
  const clearQueuedRef = useRef(clearQueuedMessages);
  clearQueuedRef.current = clearQueuedMessages;
  const removeQueuedRef = useRef(removeQueuedMessage);
  removeQueuedRef.current = removeQueuedMessage;

  useEffect(() => {
    return () => {
      pendingDiscardRef.current?.flush();
    };
  }, [sessionKey]);

  const visibleQueuedMessages = pendingDiscardIds
    ? queuedMessages.filter((queued) => !pendingDiscardIds.has(queued.id))
    : queuedMessages;

  const clearableMessages = visibleQueuedMessages.filter(
    (queued) =>
      queued.kind === "message" &&
      (queued.editable !== undefined ? queued.editable : queued.status !== "delivering"),
  );
  const hasClearableMessages = clearableMessages.length > 0;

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

  const handleDiscardQueue = () => {
    if (clearableMessages.length === 0) return;
    pendingDiscardRef.current?.flush();
    const ids = new Set(clearableMessages.map((q) => q.id));
    setPendingDiscardIds(ids);

    const entry = {
      ids,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      toastId: "" as string | number,
      settled: false,
      flush: () => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        if (pendingDiscardRef.current === entry) {
          pendingDiscardRef.current = null;
        }
        toast.dismiss(entry.toastId);
        setPendingDiscardIds(null);
        const hasNewClearable = queuedMessagesRef.current.some(
          (queued) =>
            !entry.ids.has(queued.id) &&
            queued.kind === "message" &&
            (queued.editable !== undefined ? queued.editable : queued.status !== "delivering"),
        );
        if (hasNewClearable) {
          for (const id of entry.ids) {
            removeQueuedRef.current(id);
          }
        } else {
          clearQueuedRef.current();
        }
      },
    };

    entry.timer = setTimeout(entry.flush, DISCARD_UNDO_MS);
    const label =
      ids.size === 1
        ? "Discarded 1 queued message"
        : `Discarded ${ids.size} queued messages`;
    entry.toastId = toast(label, {
      duration: DISCARD_UNDO_MS,
      action: {
        label: "Undo",
        onClick: () => {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(entry.timer);
          if (pendingDiscardRef.current === entry) {
            pendingDiscardRef.current = null;
          }
          setPendingDiscardIds(null);
        },
      },
    });
    pendingDiscardRef.current = entry;
  };

  if (visibleQueuedMessages.length === 0) return null;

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
      {/* Header row -- paused queue shows explicit Run now and Discard actions; active queue keeps the compact grid */}
      {isQueuePaused && !reconnecting ? (
        <div
          data-paused-queue-header="true"
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <Pause className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="whitespace-nowrap font-medium text-foreground tabular-nums">
              {visibleQueuedMessages.length} queued
            </span>
            <span aria-hidden="true">·</span>
            <span className="whitespace-nowrap">Paused</span>
            <span
              className="hidden whitespace-nowrap text-[11px] text-muted-foreground/75 sm:inline"
              title="Your queued messages are kept on the server: they go out in order even if you close this page."
            >
              · Kept on the server
            </span>
          </div>
          <div className="flex items-center gap-1.5 max-sm:w-full">
            <Button
              type="button"
              variant="default"
              onClick={resumeQueue}
              className="h-11 px-4 text-xs sm:h-8 sm:px-3 max-sm:flex-1"
            >
              Run now
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={handleDiscardQueue}
              disabled={!hasClearableMessages}
              className="h-11 px-4 text-xs hover:text-destructive sm:h-8 sm:px-3 max-sm:flex-1"
            >
              Discard
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2 py-1 text-[11px] text-muted-foreground leading-none border-b border-border bg-muted/40">
          {reconnecting ? <RefreshCw className="h-3 w-3" aria-hidden="true" /> : <Clock className="h-3 w-3" aria-hidden="true" />}
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="whitespace-nowrap">{visibleQueuedMessages.length} queued</span>
            {reconnecting && (
              <span className="inline-flex items-center gap-0.5 text-[10px] whitespace-nowrap">
                <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
                Reconnecting
              </span>
            )}
            {!reconnecting && isRunning && (
              <span className="inline-flex items-center gap-0.5 text-[10px] whitespace-nowrap">
                <Square className="h-2 w-2 fill-current" />
                <QueueWaitReason />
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
      {visibleQueuedMessages.map((queued, index) => {
        const isSettingsChange = queued.kind === "session-settings";
        const text = queued.kind === "message" ? extractQueuedPreviewText(queued.preview) : "";
        const attachments = queued.kind === "message"
          ? countQueuedPreviewAttachments(queued.preview)
          : 0;
        const summary = isSettingsChange
          ? describeSessionSettingsPatch(queued.patch)
          : text
            ? text.split(/\r?\n/, 1)[0]?.trim() || text
            : "Attachment-only message";
        const deliveryIssue = queued.kind === "message" ? queued.deliveryIssue : undefined;
        // Waiting for the next turn is the normal path, not a problem: the row
        // looks like any other queued row, never the amber warning a real
        // delivery issue gets.
        const waitNote = queued.kind === "message" && !deliveryIssue ? queued.waitNote : undefined;
        const itemState = queued.kind === "message" ? queued.state : undefined;
        const isEditable = queued.kind === "message"
          ? (queued.editable !== undefined ? queued.editable : queued.status !== "delivering")
          : false;
        const cancellable = queued.kind === "message" && queued.cancellable === true;
        // Past the last point a delivering message can be taken back: the
        // running turn has read it (the runtime said so when Remove asked).
        const agentRead = queued.kind === "message" && (queued.agentRead === true || itemState === "read");
        const isProcessingAudio =
          queued.kind === "message" && queued.processingKind === "audio";
        const isNextTurn = itemState === "next_turn";
        // Shown the moment it is sent, before the server lists it: nothing to edit, move or remove yet.
        const isPending = queued.kind === "message" && queued.pending === true;
        // Handed to the running reply, which takes it in at its next pause
        // between steps: a normal wait, which can last a whole long answer.
        const joinsAtPause = itemState === "steered" && !agentRead && !deliveryIssue;
        const pauseNote = joinsAtPause
          ? "Queued safely. It joins this reply at its next pause. To have it sooner, press Stop, then Run now."
          : undefined;
        // Handed on while the chat is busy, but not in yet: its own turn waits for the running one, or it is held
        // to join the turn once a compaction is done. "Delivering…" stays for the moment of handing to an idle chat.
        const waitingItsTurn =
          itemState === "delivering" && isRunning && !agentRead && !deliveryIssue && !isProcessingAudio;
        const turnNote = waitingItsTurn ? "Queued safely. It goes in as soon as the agent can take it." : undefined;
        const isDragging = dragState?.id === queued.id;

        // Compute visual offset for non-dragged items that need to shift
        let shiftY = 0;
        if (dragState && !isDragging) {
          const dragIdx = visibleQueuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(visibleQueuedMessages.length - 1, dragIdx + deltaRows));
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
          const dragIdx = visibleQueuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(visibleQueuedMessages.length - 1, dragIdx + deltaRows));
          if (targetIdx !== dragIdx) {
            moveQueuedMessage(queued.id, visibleQueuedMessages[targetIdx]!.id);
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
              "grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2 py-0.5",
              index > 0 && "border-t border-border/50",
              editingQueuedId === queued.id && "bg-primary/10 ring-1 ring-inset ring-primary/30",
              deliveryIssue && "bg-amber-500/5",
              isDragging && "bg-accent/60 shadow-sm rounded",
            )}
          >
            <div
              className={cn(
                "flex items-center justify-center text-muted-foreground/50 cursor-grab active:cursor-grabbing touch-none",
                isDragging && "cursor-grabbing",
                (!isEditable || isSettingsChange) && "pointer-events-none cursor-default",
                !isEditable && !isSettingsChange && "opacity-30",
              )}
              title={isSettingsChange
                ? "Applies at the next turn boundary"
                : deliveryIssue
                  ? deliveryIssue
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
                  ? <TriangleAlert className="h-3 w-3 text-amber-600 dark:text-amber-400" />
                : <GripVertical className="h-3 w-3" />}
            </div>
            <div className="min-w-0 py-0.5">
              <p className={cn(
                "truncate text-xs text-foreground/80",
                isSettingsChange && "font-medium text-primary/90",
              )}>{summary}</p>
              {deliveryIssue && (
                <p
                  className="text-[10px] leading-tight text-amber-700 dark:text-amber-300"
                  role="status"
                >
                  {deliveryIssue}
                </p>
              )}
              {/* Said once: the grey "Next turn" label shows it, so the note is
                  for screen readers and the label's tooltip only. */}
              {waitNote && <span className="sr-only">{waitNote}</span>}
              {pauseNote && <span className="sr-only">{pauseNote}</span>}
              {turnNote && <span className="sr-only">{turnNote}</span>}
            </div>
            <div
              className={cn(
                "text-right text-[10px] text-muted-foreground",
                deliveryIssue && "font-medium text-amber-700 dark:text-amber-300",
              )}
              title={deliveryIssue ?? waitNote ?? pauseNote ?? turnNote}
              role={isProcessingAudio ? "status" : undefined}
              aria-live={isProcessingAudio ? "polite" : undefined}
            >
              {agentRead
                ? "Read"
                : isProcessingAudio
                  ? "Processing audio…"
                  : isNextTurn
                    ? "Next turn"
                    : deliveryIssue
                      ? queued.status === "delivering" ? "Next turn" : "Paused"
                      : joinsAtPause
                        ? "Joins at next pause"
                      : waitingItsTurn
                        ? WAITING_ITS_TURN
                      : queued.status === "delivering"
                        ? "Delivering…"
                        : queued.status === "applying"
                          ? "Applying…"
                          : isSettingsChange && isRunning
                            ? "After this turn"
                            : isSettingsChange
                              ? "Next turn"
                              : attachments > 0
                                ? `${attachments} file${attachments === 1 ? "" : "s"}`
                                : ""}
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
                <button
                  type="button"
                  onClick={() => handleEdit(queued.id)}
                  disabled={!isEditable}
                  className={cn(
                    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground",
                    editingQueuedId === queued.id ? "text-primary" : "text-muted-foreground/50",
                    !isEditable && "pointer-events-none opacity-40",
                  )}
                  title={isPending
                    ? "Sending…"
                    : !isEditable
                    ? deliveryIssue
                      ? "Already queued on the server for the next turn"
                      : "Already delivering into the current run"
                    : "Edit"}
                >
                  <Pencil className="h-2.5 w-2.5" />
                </button>
                {/* A delivering message stays removable until the agent
                    reads it: the runtime takes it off the running turn's
                    queue up to the next tool-call seam, and says when it is
                    too late rather than pretending (#20). */}
                <button
                  type="button"
                  onClick={() => removeQueuedMessage(queued.id)}
                  disabled={agentRead || isPending}
                  className={cn(
                    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/50 transition-colors hover:bg-accent hover:text-foreground",
                    (agentRead || isPending) && "pointer-events-none opacity-40",
                  )}
                  title={isPending
                    ? "Sending…"
                    : queued.status === "delivering"
                    ? agentRead
                      ? "The agent has already read this"
                      : deliveryIssue
                        ? "Remove from the next turn"
                        : isProcessingAudio && cancellable
                          ? "Cancel attachment processing"
                          : "Remove before the agent reads it"
                    : isNextTurn
                      ? "Remove from the next turn"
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
