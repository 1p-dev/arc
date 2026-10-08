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
    // The notice surface on the floating tier (ruling 65), its tone colouring the icon
    expect(card).toHaveClass("notice-surface", "notice-floating", "notice-warning");
    expect(card).not.toHaveClass("border", "shadow-lg");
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

  it("dismisses an ordinary standard toast when its surface is clicked", async () => {
    render(<Toaster />);
    act(() => {
      toast.success("Settings saved");
    });

    const title = await screen.findByText("Settings saved");
    const toastElement = title.closest("[data-sonner-toast]");
    expect(toastElement).not.toBeNull();
    expect(toastElement?.querySelector("[data-close-button]")).not.toBeNull();

    fireEvent.click(title);

    await waitFor(() => expect(toastElement).toHaveAttribute("data-removed", "true"));
  });

  it("keeps a non-dismissible toast open when its surface is clicked", async () => {
    render(<Toaster />);
    act(() => {
      toast.warning("Reconnecting", {
        duration: Number.POSITIVE_INFINITY,
        dismissible: false,
      });
    });

    const title = await screen.findByText("Reconnecting");
    const toastElement = title.closest("[data-sonner-toast]");
    expect(toastElement).toHaveAttribute("data-dismissible", "false");

    fireEvent.click(title);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(toastElement).not.toHaveAttribute("data-removed", "true");
  });
});
