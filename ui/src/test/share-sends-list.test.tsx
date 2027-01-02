/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, JAKE_PID, memberRow, SESSION, shareRow, SHARE_ID, type FakeGateway } from "./helpers/sharing-fixtures";

// The sends of a shared document and Send changes (private-repo/1p/plans/shared-documents/
// D15, D17 to D20 as amended, A13, A42, finding 7): who, when, to whom, what a
// send was built on by hash, the copy's state, the diff, and no Go back.

const state = vi.hoisted(() => ({ gateway: null as unknown as FakeGateway }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SendChangesDialog } from "@/components/sharing/SendChangesDialog";
import { sendOutcomeWords } from "@/components/sharing/send-words";
import { ShareSendsList } from "@/components/sharing/ShareSendsList";
import { readShareView } from "@/components/sharing/share-types";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";

const SHARE = readShareView(shareRow())!;

function send(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sendId: "s1",
    filename: "agreement.md",
    direction: "received",
    sender: { participantId: JAKE_PID, name: "Jake", installation: "Jake's Player One", self: false },
    recipients: null,
    note: "",
    details: { kind: "text", added: 1, removed: 1, hunkCount: 1, patchComplete: true },
    hunkList: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }],
    sha256: "h1",
    builtOnSha256: null,
    size: 10,
    reason: "send",
    state: "arrived",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function renderList(sends: Array<Record<string, unknown>>, copies: Array<Record<string, unknown>> = [], onSendChanges = vi.fn()) {
  state.gateway = fakeGateway((method) => (method === "shares.sends.list" ? { ok: true, sends, copies } : { ok: true }));
  render(
    <ShareSendsList sessionKey={SESSION} share={SHARE} filename="agreement.md" open onOpenChange={() => undefined} onSendChanges={onSendChanges} />,
  );
  return screen.findByRole("dialog", { name: "Sends" });
}

beforeEach(() => resetSharesStoreForTest());
afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
});

describe("the sends list", () => {
  it("lists who, when, to whom and the note, a member's under the Foreign agent label", async () => {
    const dialog = await renderList([
      send({ sendId: "a", note: "Fixed clause 4", createdAt: 2 }),
      send({ sendId: "b", direction: "sent", sender: { participantId: "me", name: "Felix", self: true }, recipients: [{ participantId: JAKE_PID, name: "Jake", outcome: "taken_up" }], createdAt: 1 }),
    ]);
    const jake = await within(dialog).findByText("Fixed clause 4");
    const row = jake.closest("[data-share-send]") as HTMLElement;
    expect(row.textContent).toContain("Jake");
    expect(row.textContent).toContain("Foreign agent");
    const mine = dialog.querySelector('[data-share-send="b"]') as HTMLElement;
    expect(mine.textContent).toContain("You");
    expect(mine.textContent).toContain("to Jake");
    expect(mine.textContent).not.toContain("Foreign agent");
  });

  it("names what a send was built on by hash among the listed sends, or a copy never received", async () => {
    const dialog = await renderList([
      send({ sendId: "new", sha256: "h2", builtOnSha256: "h1", createdAt: 3 }),
      send({ sendId: "mine", direction: "sent", sha256: "h1", sender: { participantId: "me", name: "Felix", self: true }, createdAt: 2 }),
      send({ sendId: "stray", sha256: "h9", builtOnSha256: "h-unknown", createdAt: 1 }),
    ]);
    await waitFor(() => expect(dialog.querySelectorAll("[data-share-send]")).toHaveLength(3));
    expect(dialog.querySelector('[data-share-send="new"]')?.textContent).toContain("built on your send");
    expect(dialog.querySelector('[data-share-send="stray"]')?.textContent).toContain("built on a copy you never received");
  });

  it.each([
    ["in sync", [send({ sync: "in_sync" })], [], "In sync"],
    ["behind", [send({ sendId: "a", sync: "behind" }), send({ sendId: "b", sync: "behind" })], [], "Behind: 2 sends you have not taken in"],
    ["diverged", [send({ sync: "diverged" })], [], "Diverged: your edits since your last send"],
    ["no copy", [send({ sync: "missing" })], [{ filename: "agreement.md", copy: null }], "No copy here"],
  ])("says the copy is %s", async (_label, sends, copies, words) => {
    const dialog = await renderList(sends, copies);
    await waitFor(() => expect(dialog.querySelector("[data-share-sync]")?.textContent).toBe(words));
  });

  it("an unknown sync word draws no state", async () => {
    const dialog = await renderList([send({ sync: "sideways" })]);
    await waitFor(() => expect(dialog.querySelectorAll("[data-share-send]")).toHaveLength(1));
    expect(dialog.querySelector("[data-share-sync]")).toBeNull();
  });

  it("a text send shows its diff from hunkList when selected", async () => {
    const dialog = await renderList([send({})]);
    fireEvent.click(await within(dialog).findByRole("button", { expanded: false }));
    const diff = dialog.querySelector("[data-share-send-diff]") as HTMLElement;
    expect(diff.textContent).toContain("@@ -1,1 +1,1 @@");
    expect(diff.textContent).toContain("+new");
  });

  it("a binary send shows its sizes and no diff; an unmeasured send says so", async () => {
    const dialog = await renderList([
      send({ sendId: "bin", details: { kind: "binary", sizeBefore: 10, sizeAfter: 20 }, hunkList: undefined, createdAt: 2 }),
      send({ sendId: "um", details: { kind: "unmeasured", why: "too_large" }, createdAt: 1 }),
    ]);
    await waitFor(() => expect(dialog.querySelectorAll("[data-share-send]")).toHaveLength(2));
    const open = (id: string) => fireEvent.click(within(dialog.querySelector(`[data-share-send="${id}"]`) as HTMLElement).getAllByRole("button")[0]);
    open("bin");
    expect(dialog.querySelector('[data-share-send="bin"]')?.textContent).toContain("10 bytes before, 20 bytes now");
    expect(dialog.querySelector('[data-share-send="bin"] [data-share-send-diff]')).toBeNull();
    open("um");
    expect(dialog.querySelector('[data-share-send="um"]')?.textContent).toContain("The change was not measured.");
  });

  it("a fetched row names who fetched it (finding 7)", async () => {
    const dialog = await renderList([
      send({ direction: "sent", state: "fetched", requester: { name: "Sam" }, sender: { participantId: "me", name: "Felix", self: true } }),
    ]);
    await waitFor(() => expect(dialog.textContent).toContain("Sent when Sam's agent fetched it"));
  });

  it("nothing offers Go back or a restore", async () => {
    const dialog = await renderList([send({})]);
    await waitFor(() => expect(dialog.querySelectorAll("[data-share-send]")).toHaveLength(1));
    expect(within(dialog).queryByRole("button", { name: /go back|restore/i })).toBeNull();
    expect(dialog.textContent?.toLowerCase()).not.toContain("go back");
  });

  it("Send changes in the header sends the copy as it stands", async () => {
    const onSendChanges = vi.fn();
    const dialog = await renderList([], [], onSendChanges);
    fireEvent.click(within(dialog).getByRole("button", { name: "Send changes" }));
    expect(onSendChanges).toHaveBeenCalledTimes(1);
  });
});

describe("Send changes", () => {
  function renderSend() {
    state.gateway = fakeGateway((method) =>
      method === "shares.send"
        ? { ok: true, send: { sendId: "x" }, recipients: [{ participantId: JAKE_PID, outcome: "refused", reason: "too_large" }] }
        : { ok: true },
    );
    render(<SendChangesDialog sessionKey={SESSION} share={SHARE} filename="agreement.md" open onOpenChange={() => undefined} />);
    return screen.findByRole("dialog", { name: "Send changes" });
  }

  it("sends the note to everyone by default, with the document's filename", async () => {
    const dialog = await renderSend();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "Clause 4 tightened" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    });
    expect(state.gateway.calls("shares.send")).toEqual([
      { sessionKey: SESSION, shareId: SHARE_ID, filename: "agreement.md", note: "Clause 4 tightened", to: "all" },
    ]);
  });

  it("sends to chosen roster members by participant id", async () => {
    const dialog = await renderSend();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "For Jake" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Everyone" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: memberRow().displayName as string }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    });
    expect(state.gateway.calls("shares.send")[0].to).toEqual([JAKE_PID]);
  });

  it("refuses a note past the byte cap before any call", async () => {
    const dialog = await renderSend();
    // 1,400 three-byte characters: 4,200 bytes, past the 4,096-byte cap, though only 1,400 characters.
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Note" }), { target: { value: "€".repeat(1400) } });
    expect(within(dialog).getByRole("alert").textContent).toContain("longer than 4 KiB");
    expect(within(dialog).getByRole("button", { name: "Send" })).toBeDisabled();
    expect(state.gateway.calls("shares.send")).toHaveLength(0);
  });

  it("an empty note sends nothing", async () => {
    const dialog = await renderSend();
    expect(within(dialog).getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("words an unconfirmed outcome using the existing unreachable text and falls back safely for unknown outcomes", () => {
    expect(sendOutcomeWords({ participantId: JAKE_PID, outcome: "unconfirmed", reason: "unconfirmed" })).toBe(
      sendOutcomeWords({ participantId: JAKE_PID, outcome: "unreachable", reason: "unreachable" }),
    );
    expect(sendOutcomeWords({ participantId: JAKE_PID, outcome: "future_outcome", reason: null })).toBe("sent");
  });
});
