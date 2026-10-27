import { useCallback, useRef, useState, type ReactNode } from "react";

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
import { CONNECTIONS_PAGE_LABEL } from "@/components/connections/tabs";

/**
 * "Are you sure", asked the way the rest of Admin asks it.
 *
 * Every block on this page ends something for somebody else -- a link, a
 * person's access, a public address -- and each used `window.confirm`, which
 * cannot be styled, reads as the browser speaking rather than Player One, and on a
 * phone covers the sentence that says what the action costs. This is the alert
 * dialog API keys and Vault use, behind a promise so a caller still reads as
 * "ask, then act": the dialog traps focus, Escape and Cancel both answer no, and
 * focus goes back to the control that opened it.
 *
 * The question and its cost are separate fields because they are separate
 * things: the title is what is about to happen, the description is what cannot
 * be undone afterwards.
 */
export type ConfirmQuestion = {
  /** A node, so a string another instance chose sits inside `PeerText` and
   *  cannot reorder the question around it. */
  title: ReactNode;
  description: string;
  /** The verb on the button that goes ahead. Names the act, never "OK". */
  action: string;
  /** "default" for an act that loses nothing (a full resync); destructive otherwise. */
  tone?: "default" | "destructive";
};

export function useConfirmDialog(surface = `Admin › ${CONNECTIONS_PAGE_LABEL} › Confirm`): {
  confirm: (question: ConfirmQuestion) => Promise<boolean>;
  dialog: ReactNode;
} {
  const [question, setQuestion] = useState<ConfirmQuestion | null>(null);
  const answer = useRef<((go: boolean) => void) | null>(null);

  const settle = useCallback((go: boolean) => {
    answer.current?.(go);
    answer.current = null;
    setQuestion(null);
  }, []);

  const confirm = useCallback((next: ConfirmQuestion) => {
    // A second question while one is open answers the first with no: two
    // dialogs cannot both be read, and leaving a promise pending would wedge
    // whatever was waiting on it.
    answer.current?.(false);
    setQuestion(next);
    return new Promise<boolean>((resolve) => {
      answer.current = resolve;
    });
  }, []);

  const dialog = (
    <AlertDialog
      open={question !== null}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
    >
      <AlertDialogContent data-assist-surface={surface}>
        <AlertDialogHeader>
          <AlertDialogTitle>{question?.title}</AlertDialogTitle>
          <AlertDialogDescription>{question?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={
              question?.tone === "default" ? undefined : "bg-destructive text-destructive-foreground hover:bg-destructive/90"
            }
            onClick={() => settle(true)}
          >
            {question?.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirm, dialog };
}
