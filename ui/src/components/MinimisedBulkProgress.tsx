/* eslint-disable react-refresh/only-export-components -- the hook is the point
   of the module; the card is what it renders. */
import { useEffect } from "react";
import { Maximize2, RotateCcw, Trash2 } from "lucide-react";

import { CUSTOM_TOAST_OPTIONS, ToastCard, toast } from "@/components/ui/sonner";

/**
 * A long bulk operation, folded down to a toast so it stops owning the screen.
 *
 * Deleting or restoring a few hundred chats takes minutes, and a modal that
 * cannot be put down means the operator either watches it or abandons the
 * page. Minimising keeps the run visible and cancellable while they get on
 * with something else.
 *
 * Shared rather than written twice: the Trash page grew this first and the
 * sidebar's selection delete did not have it, which is exactly the split that
 * let the two progress dialogs drift apart until one said "Cancel after this
 * chat" and the other "Cancel".
 */
export type MinimisedBulkProgress = {
  /** Headline, e.g. "Deleting chats" or "Moving chats to Trash". */
  title: string;
  /** Destructive work gets the red bar and the bin. */
  destructive: boolean;
  completed: number;
  total: number;
  cancelRequested: boolean;
  /** Still working out what it is about to touch, so there is no count yet. */
  preparing?: boolean;
};

function MinimisedBulkProgressCard({
  progress,
  restore,
}: {
  progress: MinimisedBulkProgress;
  restore: () => void;
}) {
  const { title, destructive, completed, total, cancelRequested, preparing } = progress;
  const fraction = total > 0 ? completed / total : 0;

  return (
    <ToastCard
      title={title}
      // No per-chat title here either: a name replaced roughly once a second is
      // a flicker nobody can read, and the count says the same thing steadily.
      description={(
        <span className="block text-xs tabular-nums">
          {preparing
            ? "Preparing · Keep this tab open"
            : cancelRequested
              ? "Cancelling after this chat · Keep this tab open"
              : `${completed} of ${total} complete · Keep this tab open`}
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
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={completed}
          aria-valuetext={`${completed} of ${total} items`}
          className={`absolute bottom-0 left-0 h-1 w-full origin-left transition-transform duration-200 ease-out motion-reduce:transition-none ${
            destructive ? "bg-destructive" : "bg-primary"
          }`}
          style={{ transform: `scaleX(${fraction})` }}
        />
      )}
    />
  );
}

/**
 * Show the minimised card while `progress` is set, and take it away when it is
 * not. Pass null whenever the dialog is on screen or the run has finished.
 *
 * `toastId` keeps each surface's toast distinct, so a Trash-page run and a
 * sidebar run do not overwrite one another.
 */
export function useMinimisedBulkProgressToast(
  toastId: string,
  progress: MinimisedBulkProgress | null,
  restore: () => void,
): void {
  useEffect(() => {
    if (!progress) {
      toast.dismiss(toastId);
      return;
    }
    const snapshot = progress;
    toast.custom(
      () => <MinimisedBulkProgressCard progress={snapshot} restore={restore} />,
      {
        ...CUSTOM_TOAST_OPTIONS,
        id: toastId,
        duration: Number.POSITIVE_INFINITY,
        dismissible: false,
      },
    );
  }, [toastId, progress, restore]);

  // A surface that unmounts mid-run must not leave its toast behind.
  useEffect(() => () => {
    toast.dismiss(toastId);
  }, [toastId]);
}
