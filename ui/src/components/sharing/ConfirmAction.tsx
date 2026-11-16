import { useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { SHARE_SMALL_BUTTON } from "./ShareSection";

/**
 * How the asking button looks: `outline` beside other buttons, `quiet` for a
 * small text action in a row (New link, Remove), `danger` for End and Leave
 * at the foot of a share, `solid` for the filled red destructive button that
 * must be easy to find (Stop sharing on the Share dialog's choices, Frank,
 * 2026-11-16: "bottom right, in red box"). All are the compact h-8 controls.
 */
export type ConfirmActionTone = "outline" | "quiet" | "danger" | "solid";

const TONE_CLASS: Record<ConfirmActionTone, string> = {
  outline: "",
  quiet: "text-muted-foreground",
  danger: "text-destructive hover:bg-destructive/10 hover:text-destructive",
  solid: "",
};

const TONE_VARIANT = { outline: "outline", quiet: "ghost", danger: "ghost", solid: "destructive" } as const;

/**
 * A button that asks first: End, Leave, Remove, Rotate and Refuse all each
 * say what they will do and wait for a second click before anything is sent.
 */
export function ConfirmAction({
  label,
  title,
  description,
  confirmLabel,
  onConfirm,
  disabled = false,
  destructive = true,
  tone = "outline",
  icon: Icon,
}: {
  label: ReactNode;
  title: ReactNode;
  description: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  destructive?: boolean;
  tone?: ConfirmActionTone;
  icon?: LucideIcon;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={TONE_VARIANT[tone]}
        className={cn(SHARE_SMALL_BUTTON, "gap-1.5", TONE_CLASS[tone])}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {Icon ? <Icon aria-hidden /> : null}
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={destructive ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              {confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
