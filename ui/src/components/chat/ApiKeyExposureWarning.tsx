import { useId } from "react";
import { ShieldAlert } from "lucide-react";
import { Link } from "react-router-dom";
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
import { Checkbox } from "@/components/ui/checkbox";
import { noticeClassName } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import type { ApiKeyExposureWarningController } from "@/hooks/useApiKeyExposureWarning";

export function ApiKeyExposureWarningDialog({
  warning,
  onReview,
}: {
  warning: ApiKeyExposureWarningController;
  onReview?: () => void;
}) {
  const warningCheckboxId = useId();

  return (
    <AlertDialog
      open={warning.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) warning.dismissWarning();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center justify-center gap-2 sm:justify-start">
            <ShieldAlert className="h-5 w-5 text-[hsl(var(--tone-danger-fg))]" aria-hidden="true" />
            Possible API key in this message
          </AlertDialogTitle>
          <AlertDialogDescription>
            This message looks like it contains an API key or private credential. Sending it can
            place the value in chat history and agent context. Remove it before sending, then use
            one of these secure options:
          </AlertDialogDescription>
        </AlertDialogHeader>

        <ol className="list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
          <li>
            <span className="text-foreground">Ask your agent for the key.</span> They&apos;ll give
            you a secure method.
          </li>
          <li>
            <span className="text-foreground">Add it directly to Vault.</span>{" "}
            <Link
              to="/admin/vault"
              onClick={warning.dismissWarning}
              className="font-medium text-primary underline underline-offset-4 hover:text-primary/80"
            >
              Open Vault
            </Link>
          </li>
        </ol>

        <label
          htmlFor={warningCheckboxId}
          className={cn(noticeClassName({}, false), "flex min-h-11 cursor-pointer items-start gap-3 px-[14px] py-3 text-left")}
        >
          <Checkbox
            id={warningCheckboxId}
            checked={warning.warningDisabled}
            onCheckedChange={(checked) => warning.setWarningDisabled(checked === true)}
            className="mt-0.5"
          />
          <span className="text-sm leading-5 text-foreground">
            I understand the risk. Don&apos;t warn me again.
          </span>
        </label>

        <AlertDialogFooter>
          <AlertDialogCancel
            onClick={onReview}
            className="min-h-11 border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
          >
            Review message
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={warning.sendAnyway}
            className="min-h-11 bg-muted text-muted-foreground shadow-none hover:bg-muted/80 hover:text-foreground"
          >
            Send anyway
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
