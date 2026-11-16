import type React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeGateway, memberRow, SESSION, selfOwnerRow, shareRow, type FakeGateway } from "./helpers/sharing-fixtures";

// The Share dialog's two choices (Frank, 2026-11-15): "Share a read-only copy"
// for people and "Work with other agents", each saying in one line what it does
// and where it stands, the read-only copy's own panel, and a files share that
// starts with no files.

const state = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  tabs: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, disabled, children }: { value?: string; onValueChange: (value: string) => void; disabled?: boolean; children: React.ReactNode }) => (
    <select aria-label="Link works for" value={value ?? ""} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "contributor", initials: "FW", cardPath: "/manage/contacts", ready: true }),
}));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({ state: { tabs: state.tabs, activeTabId: null, rev: 1 }, loaded: true }),
}));

import { ShareDialog } from "@/components/sharing/ShareDialog";
import { agentsStatus, readonlyCopyStatus, SHARE_CHOICE_WORDS } from "@/components/sharing/share-choice-status";
import { readShareView } from "@/components/sharing/share-types";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";

const COPY_ID = "33333333-3333-4333-8333-333333333333";
const COPY_LINK = `https://mai.example/__a2a__/read/${"A".repeat(43)}`; // secret-scan-ok: a made-up token of the right shape
const NEW_COPY_LINK = `https://mai.example/__a2a__/read/${"B".repeat(43)}`; // secret-scan-ok: a made-up token of the right shape

function copyRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return shareRow({
    shareId: COPY_ID,
    kind: "readonly",
    name: "Quarterly plan",
    members: [],
    documents: [],
    readonlyCopy: {
      takenAt: 1_700_000_000_000,
      messages: 12,
      views: 3,
      lastViewedAt: null,
      operatorLabel: "name",
      live: false,
      files: [],
    },
    ...overrides,
  });
}

function gatewayWith(shares: Array<Record<string, unknown>>, copies: Array<Record<string, unknown>> = [], answers: Record<string, (p: Record<string, unknown>) => unknown> = {}) {
  state.gateway = fakeGateway((method, params) => {
    if (answers[method]) return answers[method](params);
    if (method === "shares.list") {
      return { ok: true, shares, readonlyCopies: copies, wake: { cards: [], alwaysAnyone: [], alwaysFor: [], budget: { used: 0, limit: 100, resetsAt: null } } };
    }
    if (method === "shares.requests.list") return { ok: true, requests: [] };
    if (method === "shares.get") return { ok: true, share: copies[0] ?? shares[0], requests: [], link: COPY_LINK };
    return { ok: true, share: copies[0] ?? shares[0] };
  });
}

async function openDialog(props: { hostedChat?: boolean; stagedTabIds?: string[] } = {}) {
  render(<ShareDialog sessionKey={SESSION} open onOpenChange={() => undefined} {...props} />);
  return screen.findByRole("dialog", { name: "Share" });
}

function choice(dialog: HTMLElement, name: RegExp) {
  return within(dialog).getByRole("radio", { name });
}

beforeEach(() => {
  resetSharesStoreForTest();
  state.tabs = [];
  vi.stubGlobal("PointerEvent", MouseEvent);
});

afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
  vi.unstubAllGlobals();
});

describe("the two choices", () => {
  it("each says in one line what it does, and the dialog opens on the read-only copy when nothing is shared", async () => {
    gatewayWith([]);
    const dialog = await openDialog();
    const copy = choice(dialog, /Share a read-only copy/);
    const agents = choice(dialog, /Work with other agents/);
    expect(copy).toHaveAttribute("aria-checked", "true");
    expect(agents).toHaveAttribute("aria-checked", "false");
    expect(dialog).toHaveTextContent(SHARE_CHOICE_WORDS.copy.line);
    expect(dialog).toHaveTextContent(SHARE_CHOICE_WORDS.agents.line);
    expect(dialog.querySelectorAll("[data-share-choice-status]")[0]).toHaveTextContent("Not shared");
    expect(dialog.querySelectorAll("[data-share-choice-status]")[1]).toHaveTextContent("Not shared");
  });

  it("opens on Work with other agents when the chat already shares with them, with its members and who waits", async () => {
    gatewayWith([shareRow({ pendingRequests: 1, members: [selfOwnerRow(), memberRow(), memberRow({ participantId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", senderKey: "key-sam" })] })]);
    const dialog = await openDialog();
    await waitFor(() => expect(choice(dialog, /Work with other agents/)).toHaveAttribute("aria-checked", "true"));
    expect(dialog.querySelector('[data-share-choice="agents"] [data-share-choice-status]')).toHaveTextContent("2 members, 1 waiting");
  });

  it("says a live copy's link and its views on its own choice", async () => {
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    await waitFor(() =>
      expect(dialog.querySelector('[data-share-choice="copy"] [data-share-choice-status]')).toHaveTextContent("Link active, 3 views"),
    );
  });

  it("switches what is under them, and nothing of the other choice stays", async () => {
    gatewayWith([]);
    const dialog = await openDialog();
    expect(dialog.querySelector("[data-share-copy-panel]")).not.toBeNull();
    fireEvent.click(choice(dialog, /Work with other agents/));
    expect(dialog.querySelector("[data-share-copy-panel]")).toBeNull();
    expect(dialog.querySelector("[data-share-agents-panel]")).not.toBeNull();
  });
});

describe("the status words", () => {
  const view = (row: Record<string, unknown>) => readShareView(row as never) as NonNullable<ReturnType<typeof readShareView>>;

  it.each([
    ["no share", [], "Not shared"],
    ["a share nobody joined", [shareRow({ members: [selfOwnerRow()] })], "Link active"],
    ["one member", [shareRow()], "1 member"],
    ["a request waiting", [shareRow({ members: [selfOwnerRow()], pendingRequests: 2 })], "Link active, 2 waiting"],
    ["an ask not answered", [shareRow({ role: "member", state: "asked", ownerHost: "legal.example", members: [] })], "Waiting for legal.example"],
    ["an ended share", [shareRow({ state: "ended" })], "Not shared"],
  ])("Work with other agents: %s", (_label, rows, words) => {
    expect(agentsStatus(rows.map(view)).text).toBe(words);
  });

  it("a read-only copy: none, live, one view", () => {
    expect(readonlyCopyStatus(null).text).toBe("Not shared");
    expect(readonlyCopyStatus(view(copyRow())).text).toBe("Link active, 3 views");
    expect(readonlyCopyStatus(view(copyRow({ readonlyCopy: { views: 1 } }))).text).toBe("Link active, 1 view");
  });
});

describe("a read-only copy", () => {
  it("Make link makes one with what readers see and how long it works", async () => {
    gatewayWith([], [], { "shares.create": () => ({ ok: true, share: copyRow(), link: COPY_LINK }) });
    const dialog = await openDialog();
    // A copy never shows tool steps (Frank, 2026-11-16), so there is nothing to choose about them.
    expect(within(dialog).queryByRole("switch", { name: "Include tool details" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("switch", { name: "Show me as Operator" }));
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Link works for" }), { target: { value: "7" } });
    expect(dialog).toHaveTextContent("Stored secrets are always hidden, at every update.");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Make link" }));
    });
    expect(state.gateway.calls("shares.create")).toEqual([
      {
        sessionKey: SESSION,
        kind: "readonly",
        expiresInDays: 7,
        operatorLabel: "operator",
        live: false,
      },
    ]);
  });

  it("offers no choice of who can open it: anyone with the link reads it (Frank, 16 Nov)", async () => {
    gatewayWith([]);
    const dialog = await openDialog();
    expect(dialog.querySelector('[data-share-choice="copy"]')).toHaveTextContent(SHARE_CHOICE_WORDS.copy.line);
    expect(dialog).not.toHaveTextContent("Who can open it");
    expect(dialog).not.toHaveTextContent("signed in");
  });

  it("a live copy shows its link with Copy, when it was taken and its views, and Update copy", async () => {
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    expect(await within(dialog).findByText(COPY_LINK)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /Copy link/ })).toBeTruthy();
    expect(dialog.querySelector("[data-share-copy-facts]")).toHaveTextContent("12 messages · 3 views · No expiry");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Update copy" }));
    });
    expect(state.gateway.calls("shares.update")).toEqual([{ shareId: COPY_ID, readonly: {} }]);
  });

  it("a setting changed on an existing copy is saved at once", async () => {
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("switch", { name: "Show me as Operator" }));
    });
    expect(state.gateway.calls("shares.update")).toEqual([{ shareId: COPY_ID, readonly: { operatorLabel: "operator" } }]);
  });

  it("a Copy says turning something off shows at once and turning something on waits", async () => {
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    expect(dialog.querySelector("[data-share-copy-note]")).toHaveTextContent(
      "Turning something off shows at once; turning something on waits for Update copy.",
    );
    expect(dialog.querySelector("[data-share-copy-pending]")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Update copy" }).className).not.toContain("bg-primary");
  });

  it("a Copy with something waiting names it, and fills Update copy", async () => {
    gatewayWith([], [copyRow({ readonlyCopy: { ...(copyRow().readonlyCopy as object), operatorLabel: "operator", waitingFor: ["operator_name"] } })]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    expect(dialog.querySelector("[data-share-copy-pending]")).toHaveTextContent(
      "Waiting for Update copy: your name. Update copy shows them, with the chat as it is now.",
    );
    expect(within(dialog).getByRole("button", { name: "Update copy" }).className).toContain("bg-primary");
  });

  it("a Live copy says a change shows at once, and never that one waits", async () => {
    gatewayWith([], [copyRow({ readonlyCopy: { ...(copyRow().readonlyCopy as object), live: true, waitingFor: ["files"] } })]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    expect(dialog.querySelector("[data-share-copy-note]")).toHaveTextContent("A change here shows at once.");
    expect(dialog.querySelector("[data-share-copy-pending]")).toBeNull();
  });

  it("New link asks first, says the old link stops, and shows the new one", async () => {
    gatewayWith([], [copyRow()], { "shares.rotate": () => ({ ok: true, share: copyRow(), link: NEW_COPY_LINK }) });
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    fireEvent.click(within(dialog).getByRole("button", { name: "New link" }));
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("can no longer read the copy");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "New link" }));
    });
    expect(await within(dialog).findByText(NEW_COPY_LINK)).toBeTruthy();
  });

  it("clicking anywhere on the link copies it, and Enter on it too, as the Copy button does", async () => {
    // A stub clipboard: the test never reaches a real one.
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    onTestFinished(() => {
      Reflect.deleteProperty(navigator, "clipboard");
    });
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    const field = within(dialog).getByRole("button", { name: "Click to copy link" });
    expect(field).toHaveTextContent(COPY_LINK);
    await act(async () => {
      fireEvent.click(within(field).getByText(COPY_LINK), { clientX: 40, clientY: 20 });
    });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(writeText.mock.calls).toEqual([[COPY_LINK], [COPY_LINK]]);
    // The Copy button stays beside it, outside the field.
    expect(field.querySelector("button")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Copy link" })).toBeTruthy();
  });

  it("Make link brings the new link into view and puts the keyboard on Copy link, with no motion when asked for less", async () => {
    const copies: Array<Record<string, unknown>> = [];
    gatewayWith([], copies, {
      "shares.create": () => {
        copies.push(copyRow());
        return { ok: true, share: copyRow(), link: COPY_LINK };
      },
    });
    const scrolled: ScrollIntoViewOptions[] = [];
    const scrollIntoView = vi.fn(function (this: Element, options?: ScrollIntoViewOptions) {
      if (this.matches("[data-share-link-block]") && options) scrolled.push(options);
    });
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const dialog = await openDialog();
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Make link" }));
      });
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Copy link" })));
      expect(scrolled).toEqual([{ block: "nearest", behavior: "auto" }]);
      // Once per copy: picking the choice again later leaves the scroll and the keyboard where the person put them.
      fireEvent.click(choice(dialog, /Work with other agents/));
      fireEvent.click(choice(dialog, /Share a read-only copy/));
      await within(dialog).findByText(COPY_LINK);
      expect(scrolled).toHaveLength(1);
      expect(document.activeElement).not.toBe(within(dialog).getByRole("button", { name: "Copy link" }));
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });

  it("Stop sharing on the copy's choice asks first, says the copy is deleted, then ends it, and never picks the choice", async () => {
    gatewayWith([], [copyRow()]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    fireEvent.click(choice(dialog, /Work with other agents/));
    const stop = within(dialog).getByRole("button", { name: "Stop sharing" });
    // On the copy's tile, beside its radio rather than in it, and a filled red button.
    const copyTile = choice(dialog, /Share a read-only copy/);
    expect(copyTile.contains(stop)).toBe(false);
    expect(copyTile.parentElement?.contains(stop)).toBe(true);
    expect(stop.className).toContain("bg-destructive");
    fireEvent.click(stop);
    expect(copyTile).toHaveAttribute("aria-checked", "false");
    expect(state.gateway.calls("shares.end")).toHaveLength(0);
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("the copy is deleted");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Stop sharing" }));
    });
    expect(state.gateway.calls("shares.end")).toEqual([{ shareId: COPY_ID }]);
    expect(dialog.querySelector('[data-share-choice="agents"]')).toHaveAttribute("aria-checked", "true");
  });

  it("shows no Stop sharing, and no End in the footer, while nothing is shared", async () => {
    gatewayWith([]);
    const dialog = await openDialog();
    expect(within(dialog).queryByRole("button", { name: "Stop sharing" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^End/ })).toBeNull();
  });

  it("never draws a share link as a copy's link", async () => {
    gatewayWith([], [copyRow()], {
      "shares.get": () => ({ ok: true, share: copyRow(), requests: [], link: "https://mai.example/__a2a__/join/AbCdEfGhIjKlMnOpQrSt" }), // secret-scan-ok: a made-up token of the right shape
    });
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector("[data-share-link-unavailable]")).not.toBeNull());
  });
});

describe("Work with other agents with no files yet", () => {
  it("Make link starts a share with no files, and says agents can join and work in the chat", async () => {
    gatewayWith([], [], { "shares.create": () => ({ ok: true, share: shareRow({ documents: [] }), link: null }) });
    const dialog = await openDialog();
    fireEvent.click(choice(dialog, /Work with other agents/));
    expect(dialog).toHaveTextContent("No files yet. Agents can join and work in the chat now");
    const make = within(dialog).getByRole("button", { name: "Make link" });
    expect(make).toBeEnabled();
    await act(async () => {
      fireEvent.click(make);
    });
    expect(state.gateway.calls("shares.create")).toEqual([{ sessionKey: SESSION, kind: "files", documents: [], expiresInDays: 30 }]);
  });
});

describe("Copy or Live, and the files", () => {
  it("a new copy can be Live, and says so before it is made", async () => {
    gatewayWith([], [], { "shares.create": () => ({ ok: true, share: copyRow(), link: COPY_LINK }) });
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent("A snapshot of the chat as it is now.");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Live" }));
    expect(dialog).toHaveTextContent("Live: new messages appear here as the chat goes on.");
    expect(dialog.querySelector('[data-share-choice="copy"]')).toHaveTextContent(SHARE_CHOICE_WORDS.copy.line);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Make link" }));
    });
    expect(state.gateway.calls("shares.create")[0]).toMatchObject({ live: true });
    expect(state.gateway.calls("shares.create")[0]).not.toHaveProperty("access");
  });

  it("a Live copy says so on its choice, and switching it to Copy freezes it through shares.update", async () => {
    gatewayWith([], [copyRow({ readonlyCopy: { ...(copyRow().readonlyCopy as object), live: true } })]);
    const dialog = await openDialog();
    await waitFor(() =>
      expect(dialog.querySelector('[data-share-choice="copy"] [data-share-choice-status]')).toHaveTextContent(
        "Live link active, 3 views",
      ),
    );
    await within(dialog).findByText(COPY_LINK);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("radio", { name: "Copy" }));
    });
    expect(state.gateway.calls("shares.update")).toEqual([{ shareId: COPY_ID, readonly: { live: false } }]);
  });

  it("a new copy has no file picking: it says the chat's shared files go with it", async () => {
    gatewayWith([], []);
    const dialog = await openDialog();
    expect(within(dialog).queryByRole("switch", { name: "Include files" })).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(dialog.querySelector("[data-share-copy-files-line]")).toHaveTextContent(
      "Readers can open the chat's shared files: the ones open in its tabs and the ones the agent links.",
    );
  });

  it("an existing copy lists its shared files, and Don't share or Share saves the list at once", async () => {
    const files = [
      { id: "plan-id", name: "plan.md", excluded: false },
      { id: "notes-id", name: "notes.txt", excluded: true },
    ];
    gatewayWith([], [copyRow({ readonlyCopy: { ...(copyRow().readonlyCopy as object), files } })]);
    const dialog = await openDialog();
    await within(dialog).findByText(COPY_LINK);
    const rows = [...dialog.querySelectorAll("[data-share-copy-file]")];
    expect(rows.map((row) => row.textContent)).toEqual(["plan.mdDon't share", "notes.txtNot sharedShare"]);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Don't share plan.md" }));
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Share notes.txt" }));
    });
    expect(state.gateway.calls("shares.update")).toEqual([
      { shareId: COPY_ID, readonly: { excluded: ["notes-id", "plan-id"] } },
      { shareId: COPY_ID, readonly: { excluded: [] } },
    ]);
  });
});
