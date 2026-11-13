/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ComponentProps, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { flushSync } from "react-dom";
import { X } from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, toast, type ExternalToast } from "sonner";
import { Button, type ButtonProps } from "@/components/ui/button";
import { noticeClassName, type NoticeTone } from "@/components/ui/notice";
import { measureToastInset, TOAST_EDGE_PX, type ToastInset } from "@/components/ui/toast-clearance";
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
 * The stack's inset, measured when a toast arrives or leaves and when the
 * window resizes, so it clears the pinned sidebar and sits above the composer
 * and the phone's tab bar. The observer watches only Sonner's own output.
 *
 * A toast arrives with the inset last measured, which is stale whenever the
 * page changed since (the first toast after a load, a sidebar hidden or
 * pinned, a composer come or gone). The observer runs before the browser
 * paints the new toast, so the measure commits there and then (`flushSync`):
 * as an ordinary update it rendered a task later, and the toast's first frame
 * stood where the last one did (x 16 beside a pinned sidebar) before it jumped.
 */
function useToastInset() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [inset, setInset] = useState<ToastInset>({ left: TOAST_EDGE_PX, bottom: TOAST_EDGE_PX });
  const measure = useCallback(() => {
    const next = measureToastInset();
    flushSync(() => {
      setInset((prev) => (prev.left === next.left && prev.bottom === next.bottom ? prev : next));
    });
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = new MutationObserver(measure);
    observer.observe(host, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);
  return { hostRef, inset };
}

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();
  const { hostRef, inset } = useToastInset();
  const offset = { top: TOAST_EDGE_PX, right: TOAST_EDGE_PX, ...inset };

  return (
    <div ref={hostRef} className="contents" onClick={dismissCloseableToastFromSurface}>
      <Sonner
        theme={theme as ToasterProps["theme"]}
        // Always lay toasts out at their real height. With the default collapsed
        // stack, a taller notification jumps to its true position on hover.
        expand
        // Bottom-left (operator, 2026-11-12). The inset (above) keeps the stack
        // clear of the pinned sidebar, the composer and the phone's tab bar.
        position="bottom-left"
        offset={offset}
        mobileOffset={offset}
        // Sonner's close control is also the stable dismissal boundary used by
        // surface clicks. Non-dismissible and loading toasts keep it hidden.
        closeButton
        className="toaster group"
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

export { CUSTOM_TOAST_OPTIONS, ToastCard, Toaster, toast };
export type { ToastCardAction, ToastCardControl, ToastCardProps };
