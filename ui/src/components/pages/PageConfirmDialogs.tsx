import { type RefObject } from "react";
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
import type { SiteWideConfirmReason } from "./site-wide-confirm";

export interface DeletePageAlertDialogProps {
  open: boolean;
  pageTitle: string;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<unknown> | void;
  /** Optional control to focus when the dialog closes without deleting. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

/**
 * Confirmation before deleting an own page (used from Edit page, the sidebar row's right-click menu,
 * and Manage > Apps > Pages). Cancel changes nothing and returns focus to the triggering control.
 */
export function DeletePageAlertDialog({
  open,
  pageTitle,
  busy = false,
  onOpenChange,
  onConfirm,
  returnFocusTo,
}: DeletePageAlertDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.current;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {pageTitle}?</AlertDialogTitle>
          <AlertDialogDescription>Its tabs go with it. The apps stay.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => void onConfirm()}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface ResetDashboardAlertDialogProps {
  open: boolean;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<unknown> | void;
  /** Optional control to focus when the dialog closes on Cancel. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

/**
 * Confirmation before resetting the Dashboard page back to Arc's default tabs.
 * Cancel changes nothing and returns focus to the Reset button.
 */
export function ResetDashboardAlertDialog({
  open,
  busy = false,
  onOpenChange,
  onConfirm,
  returnFocusTo,
}: ResetDashboardAlertDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.current;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Reset the Dashboard to Arc&apos;s tabs?</AlertDialogTitle>
          <AlertDialogDescription>Tabs you added go.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={() => void onConfirm()}>
            Reset
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface WholeSiteConfirmAlertDialogProps {
  open: boolean;
  reason: SiteWideConfirmReason;
  appTitle: string;
  /** Pretend project name shown in the warning (defaults to "Harness Testing"). */
  projectName?: string;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<unknown> | void;
  /** Called when the operator chooses "Keep to this project" or dismisses without allowing. */
  onKeep?: () => void;
  /** Optional control to focus when the dialog closes on Keep. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

/**
 * One-time confirmation before setting an app from elsewhere or an app in a test (pretend) project to Whole site.
 * Keep leaves scope unchanged; Allow / Continue records the confirmation (`apps.siteWide.confirm`) and applies scope.
 */
export function WholeSiteConfirmAlertDialog({
  open,
  reason,
  appTitle,
  projectName,
  busy = false,
  onOpenChange,
  onConfirm,
  onKeep,
  returnFocusTo,
}: WholeSiteConfirmAlertDialogProps) {
  const isPretend = reason === "pretend_project";
  const body = isPretend
    ? `${projectName?.trim() || "Harness Testing"} keeps tests away from your real arc. Set to whole site, this app can read every project's records. Continue?`
    : "This app will see every project. Allow?";
  const actionLabel = isPretend ? "Continue" : "Allow";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && busy) return;
        onOpenChange(nextOpen);
        if (!nextOpen) onKeep?.();
      }}
    >
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo?.current;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Let {appTitle} see every project?</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep to this project</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              void onConfirm();
            }}
          >
            {actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
