/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultItemEditorDialog } from "@/components/settings/vault/VaultItemEditorDialog";
import type { VaultApi, VaultItem } from "@/gateway/vaultApi";

const stubApi = {
  create: vi.fn(),
  replace: vi.fn(),
  update: vi.fn(),
} as unknown as VaultApi;

function makeItem(kind: VaultItem["metadata"]["kind"], tags: string[] = []): VaultItem {
  return {
    ref: { source: "vault", provider: "player-one", id: "item-1" },
    projectId: "project-a",
    accessMode: "owner-managed",
    creator: { principalType: "operator", principalId: "operator-ui", projectId: "project-a" },
    status: "active",
    currentVersion: 1,
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      kind,
      title: "Sample item",
      tags,
      aliases: [],
    },
  };
}

afterEach(() => {
  cleanup();
});

describe("VaultItemEditorDialog OAuth item access note", () => {
  it("shows the share-first note when adding an oauth-bundle or oauth-client item and hides it for ordinary keys or rotate mode", () => {
    const noteText = "No agent or flow can use this item until you share it.";
    const { rerender } = render(
      <VaultItemEditorDialog
        api={stubApi}
        mode="create"
        open={true}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.queryByText(noteText)).toBeNull();

    const tagsInput = screen.getByPlaceholderText("openai, production, billing");
    fireEvent.change(tagsInput, { target: { value: "dropbox, oauth-client" } });
    expect(screen.getByText(noteText)).toBeTruthy();

    rerender(
      <VaultItemEditorDialog
        api={stubApi}
        mode="create"
        item={makeItem("oauth-bundle")}
        open={true}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText(noteText)).toBeTruthy();

    rerender(
      <VaultItemEditorDialog
        api={stubApi}
        mode="rotate"
        item={makeItem("oauth-bundle")}
        open={true}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.queryByText(noteText)).toBeNull();
  });
});
