import { useToast } from "@/hooks/use-toast";
import { TOAST_PHONE_TOP } from "@/components/ui/sonner";
import { Toast, ToastClose, ToastDescription, ToastProvider, ToastTitle, ToastViewport } from "@/components/ui/toast";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";

/**
 * The Radix toaster, in the Sonner toaster's places (sonner.tsx): the window's
 * bottom-left corner on a desktop (the viewport's own classes, toast.tsx), and
 * top centre on a phone, under the safe area and the floating row, each toast
 * at its own width.
 */
export function Toaster() {
  const { toasts } = useToast();
  const phone = useIsMobile();

  return (
    <ToastProvider swipeDirection="left">
      {toasts.map(function ({ id, title, description, action, className, ...props }) {
        return (
          <Toast key={id} {...props} className={cn(className, phone && "w-auto max-w-full")}>
            <div className="grid gap-1">
              {title && <ToastTitle>{title}</ToastTitle>}
              {description && <ToastDescription>{description}</ToastDescription>}
            </div>
            {action}
            <ToastClose />
          </Toast>
        );
      })}
      <ToastViewport
        className={phone ? "bottom-auto items-center pt-0" : undefined}
        style={phone ? { top: TOAST_PHONE_TOP } : undefined}
      />
    </ToastProvider>
  );
}
