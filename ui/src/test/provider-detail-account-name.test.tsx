import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";

/**
 * The provider detail modal's title is the connection's name, renamed in place
 * (Frank, 2026-11-14: "the name thing more prominent"): a press on the name
 * opens a field, Enter saves, Escape leaves it as it was and keeps the dialog
 * open. The provider and who is signed in sit beneath it.
 */

const ACCOUNT = {
  provider: "openai-codex",
  profileId: "openai-codex:default",
  profileSource: "oauth" as const,
  email: "owner@example.com",
  fetchedAt: 1,
};

function renderModal(props: { customName?: string; onRename?: (name: string) => Promise<void>; onOpenChange?: (open: boolean) => void }) {
  return render(
    <ProviderDetailModal
      open
      onOpenChange={props.onOpenChange ?? (() => {})}
      providerId="openai-codex"
      title="ChatGPT"
      customName={props.customName}
      account={ACCOUNT}
      onRename={props.onRename}
    />,
  );
}

describe("ProviderDetailModal: the connection name is the title", () => {
  it("titles the dialog with the connection's name, the provider and the account beneath it", () => {
    renderModal({ customName: "D1", onRename: vi.fn() });

    expect(screen.getByRole("dialog", { name: "D1" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "D1" })).toBeInTheDocument();
    expect(screen.getByText("ChatGPT")).toBeInTheDocument();
    // Once beneath the title and once in the Account card.
    expect(screen.getAllByText("owner@example.com")).toHaveLength(2);
    // The old small "Connection name" row is gone.
    expect(screen.queryByText("Connection name")).not.toBeInTheDocument();
  });

  it("falls back to the provider's name, and offers it as the field's placeholder", () => {
    renderModal({ onRename: vi.fn() });

    expect(screen.getByRole("heading", { level: 2, name: "ChatGPT" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Rename connection" }));
    const input = screen.getByRole("textbox", { name: "Connection name" });
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "ChatGPT");
  });

  it("takes the page's own name for a connection with none, as the Providers row shows it", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        title="OpenAI"
        defaultName="OpenAI API key"
        credential={{ authType: "API key", keyPreview: "sk-proj-...f3Qa", source: "Saved profile" }}
        onRename={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { level: 2, name: "OpenAI API key" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Rename connection" }));
    expect(screen.getByRole("textbox", { name: "Connection name" })).toHaveAttribute("placeholder", "OpenAI API key");
  });

  it("renames in place: Enter saves the new name", async () => {
    const onRename = vi.fn().mockResolvedValue(undefined);
    renderModal({ customName: "D1", onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename connection" }));
    const input = screen.getByRole("textbox", { name: "Connection name" });
    expect(input).toHaveValue("D1");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "  D2 " } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await waitFor(() => expect(onRename).toHaveBeenCalledWith("D2"));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Connection name" })).not.toBeInTheDocument());
    // The focus goes back to the name's button, not to the page.
    expect(screen.getByRole("button", { name: "Rename connection" })).toHaveFocus();
  });

  it("Escape leaves the field as it was and keeps the dialog open", () => {
    const onRename = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    renderModal({ customName: "D1", onRename, onOpenChange });

    fireEvent.click(screen.getByRole("button", { name: "Rename connection" }));
    const input = screen.getByRole("textbox", { name: "Connection name" });
    fireEvent.change(input, { target: { value: "D2" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByRole("textbox", { name: "Connection name" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "D1" })).toBeInTheDocument();
    expect(onRename).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps the field open when the page cannot save the name", async () => {
    const onRename = vi.fn().mockRejectedValue(new Error("no"));
    renderModal({ customName: "D1", onRename });

    fireEvent.click(screen.getByRole("button", { name: "Rename connection" }));
    const input = screen.getByRole("textbox", { name: "Connection name" });
    fireEvent.change(input, { target: { value: "D2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection name" }));

    await waitFor(() => expect(onRename).toHaveBeenCalledWith("D2"));
    expect(screen.getByRole("textbox", { name: "Connection name" })).toHaveValue("D2");
  });

  it("offers no rename where the caller cannot rename", () => {
    renderModal({ customName: "D1" });

    expect(screen.getByRole("heading", { level: 2, name: "D1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename connection" })).not.toBeInTheDocument();
  });
});
