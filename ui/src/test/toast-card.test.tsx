/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RefreshCw } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTOM_TOAST_OPTIONS, ToastCard, Toaster, toast } from "@/components/ui/sonner";

vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "light" }) }));

afterEach(() => {
  act(() => toast.dismiss());
  cleanup();
});

describe("ToastCard", () => {
  it("keeps enhanced notification features on the shared toast surface", () => {
    const activate = vi.fn();
    const runAction = vi.fn();
    const close = vi.fn();

    render(
      <ToastCard
        title="A newer version is ready"
        description="Reloading this page in 5 s"
        icon={<RefreshCw />}
        tone="warning"
        onClick={activate}
        action={{ label: "Reload now", onClick: runAction, variant: "destructive" }}
        closeAction={{ label: "Close notification", onClick: close }}
        progress={<div data-testid="toast-progress" />}
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveClass(
      "rounded-lg",
      "border-border",
      "bg-background",
      "shadow-lg",
      "shadow-black/10",
    );
    expect(screen.getByTestId("toast-progress")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(runAction).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close notification" }));
    expect(close).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();

    fireEvent.click(card);
    expect(activate).toHaveBeenCalledOnce();
  });

  it("removes Sonner's outer chrome for enhanced notifications", () => {
    expect(CUSTOM_TOAST_OPTIONS).toEqual({
      unstyled: true,
      classNames: {
        toast: "!border-0 !bg-transparent !p-0 !shadow-none",
      },
    });
  });

  it("dismisses a closeable standard toast when its surface is clicked", async () => {
    render(<Toaster />);
    act(() => {
      toast.warning("Gateway restarted", {
        closeButton: true,
        duration: Number.POSITIVE_INFINITY,
      });
    });

    const title = await screen.findByText("Gateway restarted");
    const toastElement = title.closest("[data-sonner-toast]");
    expect(toastElement).not.toBeNull();
    expect(toastElement?.querySelector("[data-close-button]")).not.toBeNull();

    fireEvent.click(title);

    await waitFor(() => expect(toastElement).toHaveAttribute("data-removed", "true"));
  });
});
