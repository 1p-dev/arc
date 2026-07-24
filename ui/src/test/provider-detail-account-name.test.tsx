import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";

describe("ProviderDetailModal account naming", () => {
  it("edits the connection name without replacing the account identity", async () => {
    const onRename = vi.fn().mockResolvedValue(undefined);
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        title="ChatGPT Subscription"
        customName="D1"
        account={{
          provider: "openai-codex",
          profileId: "openai-codex:default",
          profileSource: "oauth",
          email: "owner@example.com",
          fetchedAt: 1,
        }}
        onRename={onRename}
      />,
    );

    expect(screen.getByText("D1")).toBeInTheDocument();
    expect(screen.getAllByText("owner@example.com")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Rename provider connection" }));
    const input = screen.getByRole("textbox", { name: "Provider connection name" });
    fireEvent.change(input, { target: { value: "D2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection name" }));

    await waitFor(() => expect(onRename).toHaveBeenCalledWith("D2"));
  });
});
