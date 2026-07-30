import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ selectedProjectId: "test-project" }),
}));

beforeEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "onboard.oauth.start") {
      return {
        ok: true,
        payload: {
          authUrl: "https://auth.example.test/sign-in",
          sessionId: "oauth-session",
          flowType: "redirect",
        },
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("provider redirect warning dialog", () => {
  it("portals outside the provider dialog and stays within the viewport", async () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Manage Provider</DialogTitle>
          <DialogDescription>Update the provider connection.</DialogDescription>
          <ProviderSetupScreen
            embedded
            initialProviderId="codex"
            recheck={() => {}}
          />
        </DialogContent>
      </Dialog>,
    );

    const providerDialog = screen.getByRole("dialog", { name: "Manage Provider" });
    const signInButton = await screen.findByRole("button", { name: "Sign in with ChatGPT" });

    vi.useFakeTimers();
    signInButton.focus();
    fireEvent.click(signInButton);

    const warningDialog = screen.getByRole("dialog", { name: "Before You Sign In" });
    expect(providerDialog).not.toContainElement(warningDialog);
    expect(warningDialog.closest("[data-easy-modal-layer]")).not.toBeNull();
    expect(warningDialog).toHaveClass(
      "max-h-[calc(100dvh-2rem)]",
      "overflow-y-auto",
      "overscroll-contain",
    );

    act(() => vi.advanceTimersByTime(2_200));
    fireEvent.click(screen.getByRole("button", { name: "I don’t understand" }));
    expect(screen.getByText("Here’s What Will Happen")).toBeVisible();

    fireEvent.keyDown(warningDialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Before You Sign In" })).not.toBeInTheDocument();
  });
});
