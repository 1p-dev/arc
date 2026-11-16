import type React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fakeGateway,
  JAKE_PID,
  memberRow,
  OTHER_SHARE_ID,
  OWNER_PID,
  requestRow,
  selfOwnerRow,
  SESSION,
  shareRow,
  SHARE_ID,
  type FakeGateway,
} from "./helpers/sharing-fixtures";

// The Share dialog (private-repo/1p/plans/shared-documents/, lanes/ui-chat.md): the files a
// share holds and the chat's file tabs that could join it, the link read once
// on a person's connection, the requests and the cap, the members, waking, and
// the chat kind in a hosted chat.

const state = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  tabs: [] as Array<Record<string, unknown>>,
  operator: { displayName: "contributor", initials: "FW", cardPath: "/manage/contacts", ready: true } as Record<string, unknown>,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
// The expiry is the house's Radix Select; jsdom cannot open its popup, so the
// test drives the same props through a native select with the field's name.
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
  useOperatorIdentity: () => state.operator,
}));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({ state: { tabs: state.tabs, activeTabId: null, rev: 1 }, loaded: true }),
}));

import { ShareDialog } from "@/components/sharing/ShareDialog";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";

const LINK = "https://mai.example/__a2a__/join/AbCdEfGhIjKlMnOpQrSt"; // secret-scan-ok: a made-up token of the right shape
const NEW_LINK = "https://mai.example/__a2a__/join/ZyXwVuTsRqPoNmLkJiHg"; // secret-scan-ok: a made-up token of the right shape

function fileTab(id: string, path: string, workspaceId = "ws-1") {
  return { id, kind: "file", title: path, source: { workspaceId, path }, openedBy: "operator", openedAt: 1 };
}

type Answers = Record<string, (params: Record<string, unknown>) => unknown>;

function gatewayWith(shares: Array<Record<string, unknown>>, answers: Answers = {}, requests: Array<Record<string, unknown>> = []) {
  state.gateway = fakeGateway((method, params) => {
    if (answers[method]) return answers[method](params);
    if (method === "shares.list") return { ok: true, shares, wake: { cards: [], alwaysAnyone: [], alwaysFor: [], budget: { used: 3, limit: 100, resetsAt: null } } };
    if (method === "shares.requests.list") return { ok: true, requests };
    if (method === "shares.get") return { ok: true, share: shares[0], requests: [], link: LINK };
    return { ok: true, share: shares[0] };
  });
}

async function openDialog(props: { hostedChat?: boolean } = {}) {
  render(<ShareDialog sessionKey={SESSION} open onOpenChange={() => undefined} {...props} />);
  return screen.findByRole("dialog", { name: "Share" });
}

/** The second choice, where the files shares live; a chat with nothing shared opens on the first. */
function chooseAgents(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("radio", { name: /Work with other agents/ }));
}

async function confirm(buttonName: RegExp | string, confirmName: string) {
  fireEvent.click(screen.getByRole("button", { name: buttonName }));
  const alert = await screen.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(within(alert).getByRole("button", { name: confirmName }));
  });
}

beforeEach(() => {
  resetSharesStoreForTest();
  state.tabs = [];
  state.operator = { displayName: "contributor", initials: "FW", cardPath: "/manage/contacts", ready: true };
  vi.stubGlobal("PointerEvent", MouseEvent);
});

afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
  vi.unstubAllGlobals();
});

describe("a new share", () => {
  it("lists only the chat's file tabs, and says the conversation is not sent", async () => {
    gatewayWith([]);
    state.tabs = [fileTab("t1", "docs/lease.md"), { id: "t2", kind: "url", title: "Site", source: { url: "https://x" }, openedBy: "agent", openedAt: 1 }];
    const dialog = await openDialog();
    chooseAgents(dialog);
    expect(dialog).toHaveTextContent("Your conversation isn't sent: they get only the files you choose and what your agent sends them.");
    expect(dialog.querySelectorAll("[data-share-document]")).toHaveLength(1);
    expect(within(dialog).getByRole("switch", { name: "Share lease.md" })).toBeTruthy();
  });

  it("offers the file open in a Files tab by its own name, and nothing for a Files tab with no file open", async () => {
    gatewayWith([]);
    state.tabs = [
      { id: "t1", kind: "folder", title: "Files", source: { workspaceId: "ws-1", path: "" }, view: { selected: "attachments/memo.pdf" }, openedBy: "operator", openedAt: 1 },
      { id: "t2", kind: "folder", title: "Files", source: { workspaceId: "ws-1", path: "docs" }, openedBy: "operator", openedAt: 1 },
    ];
    const dialog = await openDialog();
    chooseAgents(dialog);
    expect(dialog.querySelectorAll("[data-share-document]")).toHaveLength(1);
    expect(within(dialog).getByRole("switch", { name: "Share memo.pdf" })).toBeTruthy();
    expect(dialog.querySelector('[data-share-document="tab:t1"]')).toBeTruthy();
  });

  it("Make link creates the share with the turned-on tab ids and the chosen expiry in days", async () => {
    gatewayWith([], { "shares.create": () => ({ ok: true, share: shareRow(), link: LINK }) });
    state.tabs = [fileTab("t1", "docs/lease.md"), fileTab("t2", "docs/notes.md")];
    const dialog = await openDialog();
    chooseAgents(dialog);
    fireEvent.click(within(dialog).getByRole("switch", { name: "Share lease.md" }));
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Link works for" }), { target: { value: "7" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Make link" }));
    });
    expect(state.gateway.calls("shares.create")).toEqual([
      { sessionKey: SESSION, kind: "files", documents: [{ tabId: "t1" }], expiresInDays: 7 },
    ]);
  });

  it.each([
    ["case", "docs/Agreement.md", "board/agreement.md"],
    ["normalisation", "docs/Café.md", "board/Café.md"],
  ])("a second tab whose filename differs only by %s cannot be turned on", async (_label, first, second) => {
    gatewayWith([]);
    state.tabs = [fileTab("t1", first), fileTab("t2", second)];
    const dialog = await openDialog();
    chooseAgents(dialog);
    const switches = within(dialog).getAllByRole("switch");
    fireEvent.click(switches[0]);
    expect(within(dialog).getAllByRole("switch")[1]).toBeDisabled();
    expect(dialog.textContent).toContain("is already in this share");
  });
});

describe("an owner's share", () => {
  it("lists a shared document whose tab was closed, by its filename", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector('[data-share-document="doc:agreement.md"]')).not.toBeNull());
  });

  it("a tab with a filename already in the share cannot be turned on", async () => {
    gatewayWith([shareRow()]);
    state.tabs = [fileTab("t9", "elsewhere/AGREEMENT.md")];
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector('[data-share-document="tab:t9"]')).not.toBeNull());
    expect(within(dialog.querySelector('[data-share-document="tab:t9"]') as HTMLElement).getByRole("switch")).toBeDisabled();
  });

  it("a name_taken refusal is said in words and leaves the switch off", async () => {
    gatewayWith([shareRow({ documents: [] })], { "shares.update": () => ({ ok: false, code: "name_taken", message: "RAW" }) });
    state.tabs = [fileTab("t1", "docs/lease.md")];
    const dialog = await openDialog();
    const toggle = await within(dialog).findByRole("switch", { name: "Share lease.md" });
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("A file with that name is already in the share."));
    expect(state.gateway.calls("shares.update")).toEqual([{ shareId: SHARE_ID, addTabs: [{ tabId: "t1" }] }]);
    expect(within(dialog).getByRole("switch", { name: "Share lease.md" })).toHaveAttribute("aria-checked", "false");
  });

  it("opening the entry reads the link once through shares.get", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    expect(await within(dialog).findByText(LINK)).toBeTruthy();
    expect(state.gateway.calls("shares.get")).toEqual([{ shareId: SHARE_ID }]);
  });

  it.each([
    ["linkUnavailable", { ok: true, share: shareRow(), requests: [], linkUnavailable: true }],
    ["a refusal", { ok: false, code: "link_unavailable", message: "x" }],
    ["a link the page would not draw", { ok: true, share: shareRow(), requests: [], link: "javascript:alert(1)" }],
  ])("%s draws the New link line", async (_label, answer) => {
    gatewayWith([shareRow()], { "shares.get": () => answer });
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector("[data-share-link-unavailable]")).not.toBeNull());
    expect(dialog.textContent).toContain("This link cannot be shown. New link makes a new one.");
  });

  it("New link asks first and shows the new link", async () => {
    gatewayWith([shareRow()], { "shares.rotate": () => ({ ok: true, share: shareRow(), link: NEW_LINK }) });
    const dialog = await openDialog();
    await within(dialog).findByText(LINK);
    fireEvent.click(within(dialog).getByRole("button", { name: "New link" }));
    expect(state.gateway.calls("shares.rotate")).toHaveLength(0);
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("The old link stops working at once");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "New link" }));
    });
    expect(await within(dialog).findByText(NEW_LINK)).toBeTruthy();
  });

  it("Stop sharing on its choice asks first, then ends", async () => {
    gatewayWith([shareRow()]);
    await openDialog();
    await screen.findByText(LINK);
    fireEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
    expect(state.gateway.calls("shares.end")).toHaveLength(0);
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("Every member is told");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Stop sharing" }));
    });
    expect(state.gateway.calls("shares.end")).toEqual([{ shareId: SHARE_ID }]);
  });

  it("Remove asks first, then removes that member", async () => {
    gatewayWith([shareRow()]);
    await openDialog();
    await screen.findByText(LINK);
    await confirm("Remove", "Remove");
    expect(state.gateway.calls("shares.roster.remove")).toEqual([{ shareId: SHARE_ID, participantId: memberRow().participantId }]);
  });

  it("at the pending cap the list says so, and Refuse all asks first then refuses each request", async () => {
    gatewayWith([shareRow({ pendingRequests: 100 })], {}, [requestRow({ requestId: "r1" }), requestRow({ requestId: "r2" })]);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector("[data-share-pending-cap]")).not.toBeNull());
    await within(dialog).findAllByText(/asks to join/);
    expect(state.gateway.calls("shares.requests.answer")).toHaveLength(0);
    await confirm("Refuse all", "Refuse all");
    expect(state.gateway.calls("shares.requests.answer")).toEqual([
      { requestId: "r1", answer: "refuse" },
      { requestId: "r2", answer: "refuse" },
    ]);
  });

  it("at fifty members Approve is off and the dialog says why", async () => {
    const members = Array.from({ length: 50 }, (_, i) =>
      memberRow({ participantId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, senderKey: `k${i}` }),
    );
    gatewayWith([shareRow({ members })], {}, [requestRow()]);
    const dialog = await openDialog();
    const approve = await within(dialog).findByRole("button", { name: /Approve/ });
    expect(approve).toBeDisabled();
    expect(dialog.textContent).toContain("This share holds 50 members, the most it can.");
  });

  it("Wakes this chat and Anyone send the share id", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    await act(async () => {
      fireEvent.click(await within(dialog).findByRole("switch", { name: "Jake wakes this chat" }));
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("switch", { name: "Anyone in this share wakes this chat" }));
    });
    expect(state.gateway.calls("shares.roster.always")).toEqual([
      { sessionKey: SESSION, shareId: SHARE_ID, senderKey: "key-jake", on: true },
      { sessionKey: SESSION, shareId: SHARE_ID, senderKey: "*", on: true },
    ]);
  });

  it("the daily limit goes through the chat arm of shares.update", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    const box = await within(dialog).findByRole("textbox", { name: "Woken turns a day" });
    expect(dialog.textContent).toContain("3 of 100 today");
    fireEvent.change(box, { target: { value: "20" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save limit" }));
    });
    expect(state.gateway.calls("shares.update")).toEqual([{ sessionKey: SESSION, dailyWakeLimit: 20 }]);
  });
});

describe("a member's and an asker's share", () => {
  it("a member's dialog has Leave and no End, New link or Remove", async () => {
    gatewayWith([shareRow({ role: "member", members: [memberRow({ isOwner: true }), memberRow({ participantId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", isSelf: true })] })]);
    const dialog = await openDialog();
    await within(dialog).findByRole("button", { name: "Leave" });
    expect(within(dialog).queryByRole("button", { name: "End share" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "New link" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Remove" })).toBeNull();
    expect(dialog.textContent).toContain("Shared by Mai");
    expect(state.gateway.calls("shares.get")).toHaveLength(0);
  });

  it("an asked share reads Waiting for the owner's host, and nothing else of it", async () => {
    gatewayWith([shareRow({ role: "member", state: "asked", name: "", sessionKey: null, askedFromSessionKey: SESSION, ownerHost: "legal.example", members: [], documents: [] })]);
    const dialog = await openDialog();
    expect(await within(dialog).findByText("legal.example")).toBeTruthy();
    expect(dialog.textContent).toContain("Waiting for legal.example");
    expect(within(dialog).getByRole("button", { name: "Leave" })).toBeTruthy();
  });
});

describe("the chat kind", () => {
  it("makes a link with an expiry and a maximum number of uses", async () => {
    gatewayWith([], { "shares.create": () => ({ ok: true, share: null, link: LINK }) });
    const dialog = await openDialog({ hostedChat: true });
    const invite = dialog.querySelector("[data-share-chat-invite]") as HTMLElement;
    fireEvent.change(within(invite).getByRole("combobox", { name: "Link works for" }), { target: { value: "1" } });
    fireEvent.change(within(invite).getByRole("textbox", { name: "Most uses" }), { target: { value: "3" } });
    await act(async () => {
      fireEvent.click(within(invite).getByRole("button", { name: "Make invite link" }));
    });
    expect(state.gateway.calls("shares.create")).toEqual([{ sessionKey: SESSION, kind: "chat", expiresInDays: 1, maxUses: 3 }]);
    expect(await within(invite).findByText(LINK)).toBeTruthy();
  });

  it("says kind_not_supported in words until the chat arm lands", async () => {
    gatewayWith([], { "shares.create": () => ({ ok: false, code: "kind_not_supported", message: "x" }) });
    const dialog = await openDialog({ hostedChat: true });
    const invite = dialog.querySelector("[data-share-chat-invite]") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(invite).getByRole("button", { name: "Make invite link" }));
    });
    expect(within(invite).getByRole("alert")).toHaveTextContent("This kind of share is not available yet.");
  });
});

describe("the dialog's layout (operator, 2026-10-26: no overflow, every control in view, the real faces)", () => {
  it("the link is one truncated line with its Copy button beside it, under the Link heading", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    const code = await within(dialog).findByText(LINK);
    expect(code).toHaveClass("truncate", "min-w-0");
    // The link is its own click-to-copy field, taking the row's room (Frank, 2026-11-16).
    const field = code.closest("[data-copyable-prompt]") as HTMLElement;
    expect(field).toHaveClass("min-w-0", "flex-1");
    const row = field.parentElement as HTMLElement;
    expect(row).toHaveClass("min-w-0");
    expect(within(row).getByRole("button", { name: /Copy link/ })).toHaveClass("shrink-0");
    expect(row.closest("section")?.querySelector("h4")?.textContent).toBe("Link");
  });

  it("the body scrolls under a pinned header and never sideways", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    const body = dialog.querySelector("[data-share-dialog-body]") as HTMLElement;
    expect(body).toHaveClass("min-w-0", "overflow-y-auto", "overflow-x-hidden");
    expect(body.contains(within(dialog).getByRole("heading", { name: "Share" }))).toBe(false);
  });

  it("with one share it owns, Stop sharing stands on its choice, outside the share's sections, and nowhere else", async () => {
    gatewayWith([shareRow()]);
    const dialog = await openDialog();
    const stop = await within(dialog).findByRole("button", { name: "Stop sharing" });
    expect(stop.closest("[data-share-entry]")).toBeNull();
    expect(dialog.querySelector('[data-share-stop="agents"]')).toContainElement(stop);
    expect(within(dialog).queryByRole("button", { name: "End share" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "New share" }).closest("[data-share-dialog-body]")).toBeNull();
  });

  it("with two shares, each keeps its own End share", async () => {
    gatewayWith([shareRow(), shareRow({ shareId: OTHER_SHARE_ID, name: "Board" })]);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelectorAll("[data-share-entry]")).toHaveLength(2));
    for (const entry of dialog.querySelectorAll<HTMLElement>("[data-share-entry]")) {
      expect(within(entry).getByRole("button", { name: "End share" })).toBeTruthy();
    }
  });

  it("this installation's row wears the operator's card picture, never a generated face", async () => {
    state.operator = { ...state.operator, avatarUrl: "/__avatars__/operator.png" };
    gatewayWith([shareRow({ members: [selfOwnerRow(), memberRow()] })]);
    const dialog = await openDialog();
    const self = await waitFor(() => {
      const found = dialog.querySelector<HTMLElement>("[data-share-self-face]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(self.querySelector("img")?.getAttribute("src")).toBe("/__avatars__/operator.png");
    expect(self.closest("[data-share-member]")?.getAttribute("data-share-member")).toBe(OWNER_PID);
  });

  it("without a card picture the operator's row is their initials, and a member without one is theirs", async () => {
    gatewayWith([shareRow({ members: [selfOwnerRow(), memberRow({ avatarUrl: null })] })]);
    const dialog = await openDialog();
    const self = await waitFor(() => {
      const found = dialog.querySelector<HTMLElement>("[data-share-self-face]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(self.querySelector("img")).toBeNull();
    expect(self.textContent).toBe("FW");
    const jake = dialog.querySelector<HTMLElement>(`[data-share-face="${JAKE_PID}"]`) as HTMLElement;
    expect(jake.querySelector("img")).toBeNull();
    expect(jake.textContent).toContain("J");
  });

  it("a member's served picture is drawn", async () => {
    gatewayWith([shareRow({ members: [selfOwnerRow(), memberRow({ avatarUrl: "/__avatars__/share/jake.png" })] })]);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector(`[data-share-face="${JAKE_PID}"] img`)).not.toBeNull());
    expect(dialog.querySelector(`[data-share-face="${JAKE_PID}"] img`)?.getAttribute("src")).toContain("/__avatars__/share/jake.png");
  });
});
