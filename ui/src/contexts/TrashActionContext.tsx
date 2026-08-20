/* eslint-disable react-refresh/only-export-components */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Loader2, Maximize2, Minus, RotateCcw, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import {
  CUSTOM_TOAST_OPTIONS,
  ToastCard,
  toast,
} from "@/components/ui/sonner";
import { useGateway } from "@/gateway/hooks";
import {
  permanentlyDeleteChat,
  restoreChatFromTrash,
  trashSubtreeRoots,
  type TrashedChat,
} from "@/lib/chat-trash";
import {
  describeTrashFailures,
  errorMessage,
  showPersistentTrashError,
  type TrashOperationFailure,
} from "@/lib/trash-notifications";
import { chatTitleOrDefault } from "@/components/session-helpers";

export type TrashBulkAction = "restore" | "purge";

export type TrashBulkActionResult = {
  affected: number;
  failures: TrashOperationFailure[];
  cancelled: boolean;
  completed: number;
  total: number;
};

type TrashActionProgress = {
  action: TrashBulkAction;
  completed: number;
  total: number;
  currentTitle: string;
  cancelRequested: boolean;
};

type TrashActionContextValue = {
  completionEpoch: number;
  running: boolean;
  runTrashAction: (
    action: TrashBulkAction,
    chats: TrashedChat[],
    options?: { forceTrashGeneration?: boolean },
  ) => Promise<TrashBulkActionResult>;
};

const MINIMISED_TRASH_TOAST_ID = "trash-bulk-action-progress";

const TrashActionContext = createContext<TrashActionContextValue | null>(null);

function chatCountLabel(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "chat" : "chats"}`;
}

function showActionResult(action: TrashBulkAction, result: TrashBulkActionResult): void {
  const actionLabel = action === "restore" ? "restored" : "permanently deleted";
  const remaining = result.total - result.completed;
  const cancellationDetail = result.cancelled
    ? `${chatCountLabel(remaining)} left in Trash.`
    : undefined;

  if (result.failures.length > 0) {
    const failureLabel = result.failures.length === 1 ? "chat" : "chats";
    const completed = [
      result.affected > 0
        ? `${chatCountLabel(result.affected)} ${actionLabel} successfully.`
        : undefined,
      cancellationDetail,
    ].filter(Boolean).join(" ") || undefined;
    showPersistentTrashError(
      `${result.failures.length} ${failureLabel} could not be ${actionLabel}`,
      describeTrashFailures(result.failures, completed),
    );
    return;
  }

  if (result.cancelled) {
    toast.info(action === "restore" ? "Restore cancelled" : "Delete cancelled", {
      description: [
        result.affected > 0
          ? `${chatCountLabel(result.affected)} ${actionLabel}.`
          : "No chats were changed.",
        cancellationDetail,
      ].filter(Boolean).join(" "),
    });
    return;
  }

  toast.success(`${chatCountLabel(result.affected)} ${actionLabel}`);
}

function MinimizedTrashProgress({
  progress,
  restore,
}: {
  progress: TrashActionProgress;
  restore: () => void;
}) {
  const destructive = progress.action === "purge";
  const fraction = progress.total > 0 ? progress.completed / progress.total : 0;

  return (
    <ToastCard
      title={destructive ? "Deleting chats" : "Restoring chats"}
      // Same reasoning as the dialog: no per-chat title. This one is fixed
      // width so it did not resize, but a name replaced roughly once a second
      // is a flicker nobody can read, and the count says the same thing
      // steadily.
      description={(
        <span className="block text-xs tabular-nums">
          {progress.cancelRequested
            ? "Cancelling after this chat · Keep this tab open"
            : `${progress.completed} of ${progress.total} complete · Keep this tab open`}
        </span>
      )}
      icon={destructive ? <Trash2 /> : <RotateCcw />}
      tone={destructive ? "destructive" : "default"}
      onClick={restore}
      action={{
        label: "Show progress",
        icon: <Maximize2 className="h-3.5 w-3.5" />,
        onClick: restore,
        variant: "outline",
      }}
      progress={(
        <div
          role="progressbar"
          aria-label={destructive ? "Deleting chats" : "Restoring chats"}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.completed}
          aria-valuetext={`${progress.completed} of ${progress.total} items`}
          className={`absolute bottom-0 left-0 h-1 w-full origin-left transition-transform duration-200 ease-out motion-reduce:transition-none ${
            destructive ? "bg-destructive" : "bg-primary"
          }`}
          style={{ transform: `scaleX(${fraction})` }}
        />
      )}
    />
  );
}

export function TrashActionProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const [running, setRunning] = useState(false);
  const [completionEpoch, setCompletionEpoch] = useState(0);
  const [progress, setProgress] = useState<TrashActionProgress | null>(null);
  const [minimised, setMinimised] = useState(false);
  const runningRef = useRef(false);
  const cancelRequestedRef = useRef(false);

  const minimiseProgress = useCallback(() => {
    setMinimised(true);
  }, []);

  const restoreProgress = useCallback(() => {
    setMinimised(false);
  }, []);

  const cancelTrashAction = useCallback(() => {
    cancelRequestedRef.current = true;
    setProgress((previous) => previous
      ? { ...previous, cancelRequested: true }
      : previous);
  }, []);

  const runTrashAction = useCallback(async (
    action: TrashBulkAction,
    chats: TrashedChat[],
    options: { forceTrashGeneration?: boolean } = {},
  ): Promise<TrashBulkActionResult> => {
    if (runningRef.current) throw new Error("A Trash operation is already running.");

    runningRef.current = true;
    cancelRequestedRef.current = false;
    setRunning(true);
    setMinimised(false);

    try {
      const roots = trashSubtreeRoots(chats);
      const showProgress = roots.length > 2;
      let affected = 0;
      let completed = 0;
      const failures: TrashOperationFailure[] = [];

      if (showProgress) {
        setProgress({
          action,
          completed: 0,
          total: roots.length,
          currentTitle: chatTitleOrDefault(roots[0]?.title),
          cancelRequested: false,
        });
      }

      for (let index = 0; index < roots.length; index += 1) {
        if (showProgress && cancelRequestedRef.current) break;
        const chat = roots[index]!;
        if (showProgress && index > 0) {
          setProgress((previous) => previous
            ? {
                ...previous,
                currentTitle: chatTitleOrDefault(chat.title),
              }
            : previous);
        }
        try {
          affected += action === "restore"
            ? await restoreChatFromTrash(gateway, chat)
            : options.forceTrashGeneration
              ? await permanentlyDeleteChat(gateway, chat, { forceTrashGeneration: true })
              : await permanentlyDeleteChat(gateway, chat);
        } catch (error) {
          failures.push({
            title: chatTitleOrDefault(chat.title),
            message: errorMessage(
              error,
              action === "restore"
                ? "The chat could not be restored."
                : "The chat could not be permanently deleted.",
            ),
          });
        } finally {
          completed = index + 1;
          if (showProgress) {
            setProgress((previous) => previous
              ? { ...previous, completed }
              : previous);
          }
        }
      }

      const result = {
        affected,
        failures,
        cancelled: showProgress && completed < roots.length,
        completed,
        total: roots.length,
      } satisfies TrashBulkActionResult;
      showActionResult(action, result);
      return result;
    } finally {
      runningRef.current = false;
      cancelRequestedRef.current = false;
      setRunning(false);
      setProgress(null);
      setMinimised(false);
      setCompletionEpoch((value) => value + 1);
      toast.dismiss(MINIMISED_TRASH_TOAST_ID);
    }
  }, [gateway]);

  useEffect(() => {
    if (!progress || !minimised) {
      toast.dismiss(MINIMISED_TRASH_TOAST_ID);
      return;
    }
    const snapshot = progress;
    toast.custom(
      () => <MinimizedTrashProgress progress={snapshot} restore={restoreProgress} />,
      {
        ...CUSTOM_TOAST_OPTIONS,
        id: MINIMISED_TRASH_TOAST_ID,
        duration: Number.POSITIVE_INFINITY,
        dismissible: false,
      },
    );
  }, [minimised, progress, restoreProgress]);

  useEffect(() => () => {
    toast.dismiss(MINIMISED_TRASH_TOAST_ID);
  }, []);

  useEffect(() => {
    if (!running) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [running]);

  const value = useMemo<TrashActionContextValue>(() => ({
    completionEpoch,
    running,
    runTrashAction,
  }), [completionEpoch, runTrashAction, running]);

  return (
    <TrashActionContext.Provider value={value}>
      {children}
      <Dialog
        open={progress !== null && !minimised}
        onOpenChange={(open) => { if (!open) minimiseProgress(); }}
      >
        <DialogContent
          className="max-w-sm gap-4 [&>button.absolute]:hidden"
          onPointerDownOutside={(event) => event.preventDefault()}
          data-assist-surface="Trash bulk operation"
        >
          <DialogHeader className="relative pr-9">
            <DialogTitle>
              {progress?.action === "purge" ? "Deleting chats" : "Restoring chats"}
            </DialogTitle>
            {/* Deliberately no per-chat title. It used to name the chat being
                processed, which re-wrapped this paragraph on every chat and
                resized the dialog -- so the Cancel button crawled around under
                the pointer and was hard to hit. Nothing here varies now but
                two numbers, so the dialog is a fixed size by construction
                rather than by holding a moving part still. The title was not
                worth that: at roughly a chat a second it is unreadable, and
                you cannot act on it -- the count and the bar are the state
                that matters, and "cancel" does not need to know which chat is
                in flight. */}
            <DialogDescription className="min-h-10">
              {progress?.cancelRequested
                ? "Finishing the current chat. The rest will stay in Trash; keep this tab open."
                : `${progress?.completed ?? 0} of ${progress?.total ?? 0} complete. You can minimise this and continue elsewhere in Easy; keep this tab open.`}
            </DialogDescription>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute -right-1 -top-1 h-8 w-8 text-muted-foreground"
              aria-label="Minimise progress"
              title="Minimise"
              onClick={minimiseProgress}
            >
              <Minus className="h-4 w-4" />
            </Button>
          </DialogHeader>
          <div className="space-y-2">
            <Progress
              value={progress ? (progress.completed / progress.total) * 100 : 0}
              className={`h-2 [&>div]:duration-200 [&>div]:ease-out [&>div]:transition-transform motion-reduce:[&>div]:transition-none ${
                progress?.action === "purge" ? "[&>div]:bg-destructive" : ""
              }`}
              aria-label={progress?.action === "purge" ? "Deleting chats" : "Restoring chats"}
              aria-valuetext={`${progress?.completed ?? 0} of ${progress?.total ?? 0} items`}
            />
            <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
              <span>{progress?.cancelRequested ? "Cancelling after this chat" : "In progress"}</span>
              <span>{progress?.completed ?? 0}/{progress?.total ?? 0}</span>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              // Fixed width so pressing it does not resize the button under
              // the pointer as the label becomes "Cancelling…".
              className="h-8 w-28 px-3 text-xs"
              disabled={progress?.cancelRequested}
              onClick={cancelTrashAction}
            >
              {progress?.cancelRequested ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                  Cancelling…
                </>
              ) : "Cancel"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TrashActionContext.Provider>
  );
}

export function useTrashAction(): TrashActionContextValue {
  const context = useContext(TrashActionContext);
  if (!context) throw new Error("useTrashAction must be used inside TrashActionProvider.");
  return context;
}
