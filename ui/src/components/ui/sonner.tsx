/* eslint-disable react-refresh/only-export-components */
import type { ComponentProps, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { X } from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, toast, type ExternalToast } from "sonner";
import { Button, type ButtonProps } from "@/components/ui/button";
import { noticeClassName, type NoticeTone } from "@/components/ui/notice";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";

type ToasterProps = ComponentProps<typeof Sonner>;
type ToastTone = "default" | "warning" | "destructive";

interface ToastCardAction {
  label: ReactNode;
  onClick: () => void;
  icon?: ReactNode;
  variant?: ButtonProps["variant"];
}

interface ToastCardControl {
  label: string;
  onClick: () => void;
}

interface ToastCardProps {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  tone?: ToastTone;
  role?: "alert" | "status";
  action?: ToastCardAction;
  closeAction?: ToastCardControl;
  onClick?: () => void;
  progress?: ReactNode;
  descriptionClassName?: string;
  className?: string;
}

/** The toast's tone on the notice surface: the icon takes the tone's shade. */
const TOAST_TONE: Record<ToastTone, NoticeTone> = {
  default: "neutral",
  warning: "warning",
  destructive: "danger",
};

/**
 * Removes Sonner's own surface when a notification needs richer content.
 * ToastCard then supplies the same visual surface as ordinary Sonner toasts.
 */
const CUSTOM_TOAST_OPTIONS = {
  unstyled: true,
  classNames: {
    toast: "!border-0 !bg-transparent !p-0 !shadow-none",
  },
} satisfies ExternalToast;

/** Shared surface for enhanced notifications with actions, controls or progress. */
function ToastCard({
  title,
  description,
  icon,
  tone = "default",
  role = "status",
  action,
  closeAction,
  onClick,
  progress,
  descriptionClassName,
  className,
}: ToastCardProps) {
  const runControl = (event: MouseEvent<HTMLButtonElement>, callback: () => void) => {
    event.stopPropagation();
    callback();
  };

  const activateFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onClick || event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onClick();
  };

  return (
    <div
      role={role}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={activateFromKeyboard}
      className={cn(
        noticeClassName({ tone: TOAST_TONE[tone], floating: true }, false),
        "relative flex w-[min(360px,86vw)] items-start gap-3 overflow-hidden py-3 pl-[14px] pr-4",
        (closeAction || onClick) && "pr-10",
        onClick && "cursor-pointer",
        className,
      )}
    >
      {icon ? (
        <div
          aria-hidden="true"
          className="mt-0.5 shrink-0 text-[hsl(var(--notice-icon))] [&>svg]:h-4 [&>svg]:w-4"
        >
          {icon}
        </div>
      ) : null}

      <div className="min-w-0 flex-1">
        <div className="notice-title">{title}</div>
        {description ? (
          <div className={cn("mt-0.5 text-muted-foreground", descriptionClassName)}>
            {description}
          </div>
        ) : null}
        {action ? (
          <Button
            type="button"
            variant={action.variant ?? "default"}
            size="sm"
            className="mt-3 h-8 rounded-md px-3 text-xs"
            onClick={(event) => runControl(event, action.onClick)}
          >
            {action.icon}
            {action.label}
          </Button>
        ) : null}
      </div>

      {closeAction ? (
        <Button
          type="button"
          variant="ghost"
          size="square"
          aria-label={closeAction.label}
          className="absolute right-1.5 top-1.5 h-7 w-7 rounded-md text-muted-foreground shadow-none hover:bg-muted hover:text-foreground"
          onClick={(event) => runControl(event, closeAction.onClick)}
        >
          <X />
        </Button>
      ) : null}

      {progress}
    </div>
  );
}

function dismissCloseableToastFromSurface(event: MouseEvent<HTMLDivElement>): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (window.getSelection()?.toString()) return;
  if (target.closest("button, a, input, textarea, select, [role='button'], [contenteditable='true']")) {
    return;
  }

  const toastElement = target.closest("[data-sonner-toast]");
  if (toastElement?.getAttribute("data-dismissible") === "false") return;
  toastElement?.querySelector<HTMLButtonElement>("[data-close-button]")?.click();
}

/**
 * Whether a press landed on a toast. A modal layer (a dialog, a sheet) takes any press outside its content for a press
 * outside it and closes; one that stays open while its own toast is pressed (the Inbox panel's Undo) checks this first.
 */
function isToastPress(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-sonner-toast]") !== null;
}

/** A toast's gap to the screen's edges. */
const TOAST_EDGE_PX = 16;

/**
 * Where the stack stands (operator, 2026-11-13: "over the bottom left of the
 * whole page"; on a phone "at the top", "centered"). Both are fixed, known at
 * render: nothing is measured, so a toast's first frame is where it stays.
 *
 * - Desktop: the window's bottom-left corner, 16px in, over the sidebar.
 * - Phone: top centre, under the clock's room and the phone frame's rows above
 *   the page (the top row with the sidebar icon and the bell, or the
 *   assistant's strip on Admin): the frame publishes that edge as
 *   --phone-frame-head (mobile/PhoneFrame). 16px from the sides. Each toast takes its own width up to that, centred: Sonner draws
 *   phone toasts full width, so `.toaster-phone` in index.css centres them.
 */
const DESKTOP_OFFSET = TOAST_EDGE_PX;
/**
 * A phone toast's top edge: the page's top in the phone's frame, or the clock's room alone on a phone page outside
 * the frame (the sign-in page, the gates). The Radix toaster's viewport takes it too.
 */
const TOAST_PHONE_TOP = "var(--phone-frame-head, var(--safe-top))";
const PHONE_OFFSET = { top: TOAST_PHONE_TOP, right: TOAST_EDGE_PX, left: TOAST_EDGE_PX };

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();
  const phone = useIsMobile();
  const offset = phone ? PHONE_OFFSET : DESKTOP_OFFSET;

  return (
    <div className="contents" onClick={dismissCloseableToastFromSurface}>
      <Sonner
        theme={theme as ToasterProps["theme"]}
        // Always lay toasts out at their real height. With the default collapsed
        // stack, a taller notification jumps to its true position on hover.
        expand
        // The places are above (PHONE_OFFSET); Sonner's phone styles start at
        // 600px and the app's phone at 768px, so both offsets carry the same.
        position={phone ? "top-center" : "bottom-left"}
        offset={offset}
        mobileOffset={offset}
        // Sonner's close control is also the stable dismissal boundary used by
        // surface clicks. Non-dismissible and loading toasts keep it hidden.
        closeButton
        // Pressable under a modal layer: while a dialog or sheet is open its library sets the body's pointer-events to
        // none, and the toasts took it on, so a press went through them to the layer's dim (17 Dec 2026: the Inbox
        // panel's Undo after Dismiss). Sonner's own rule still keeps its hidden toasts unpressable.
        className={cn("toaster group pointer-events-auto", phone && "toaster-phone")}
        toastOptions={{
          // The notice surface on the floating tier (components/ui/notice.tsx); the type's tone colours the icon
          classNames: {
            toast: `group toast ${noticeClassName({ floating: true }, false)}`,
            title: "notice-title",
            description: "group-[.toast]:text-muted-foreground",
            icon: "text-[hsl(var(--notice-icon))]",
            success: "notice-success",
            info: "notice-info",
            warning: "notice-warning",
            error: "notice-danger",
            closeButton:
              "group-data-[dismissible=false]:hidden group-data-[type=loading]:hidden group-[.toast]:border-border group-[.toast]:bg-background group-[.toast]:text-muted-foreground group-[.toast]:shadow-sm",
            actionButton:
              "group-[.toast]:rounded-md group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
            cancelButton:
              "group-[.toast]:rounded-md group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
          },
        }}
        {...props}
      />
    </div>
  );
};

export { CUSTOM_TOAST_OPTIONS, TOAST_PHONE_TOP, ToastCard, Toaster, isToastPress, toast };
export type { ToastCardAction, ToastCardControl, ToastCardProps };
