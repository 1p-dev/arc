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
import type { Question } from "./add-existing";

/**
 * Add existing's question before a project change: the runtime's
 * confirmations (a sandboxed agent, a public write), worded as the Project
 * page words them, or what the change does elsewhere (a job leaving its
 * project). Open while there is a question.
 */
export function QuestionDialog({
  question,
  onCancel,
  onConfirm,
}: {
  question: Question | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={question !== null} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent data-assist-surface={question?.title}>
        <AlertDialogHeader>
          <AlertDialogTitle>{question?.title}</AlertDialogTitle>
          <AlertDialogDescription>Review this before the project changes.</AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="space-y-2 text-sm text-muted-foreground">
          {question?.messages.map((message) => <li key={message}>{message}</li>)}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
          <AlertDialogAction className="min-h-11" onClick={onConfirm}>{question?.confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
