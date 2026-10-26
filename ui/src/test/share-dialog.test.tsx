import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, memberRow, requestRow, SESSION, shareRow, SHARE_ID, type FakeGateway } from "./helpers/sharing-fixtures";

// The Share dialog (planning/shared-documents, lanes/ui-chat.md): the files a
// share holds and the chat's file tabs that could join it, the link read once
// on a person's connection, the requests and the cap, the members, waking, and
// the chat kind in a hosted chat.

const state = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  tabs: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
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
  vi.stubGlobal("PointerEvent", MouseEvent);
});

afterEach(() => {
  cleanup();
  resetSharesStoreForTest();
  vi.unstubAllGlobals();
});

describe("a new share", () => {
  it("lists only the chat's file tabs, and says the chat stays private", async () => {
    gatewayWith([]);
    state.tabs = [fileTab("t1", "docs/lease.md"), { id: "t2", kind: "url", title: "Site", source: { url: "https://x" }, openedBy: "agent", openedAt: 1 }];
    const dialog = await openDialog();
    expect(dialog).toHaveTextContent("This chat stays private. Only the files you turn on are shared.");
    fireEvent.click(within(dialog).getByRole("button", { name: /New share/ }));
    expect(dialog.querySelectorAll("[data-share-document]")).toHaveLength(1);
    expect(within(dialog).getByRole("switch", { name: "Share lease.md" })).toBeTruthy();
  });

  it("Make link creates the share with the turned-on tab ids and the chosen expiry in days", async () => {
    gatewayWith([], { "shares.create": () => ({ ok: true, share: shareRow(), link: LINK }) });
    state.tabs = [fileTab("t1", "docs/lease.md"), fileTab("t2", "docs/notes.md")];
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: /New share/ }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "Share lease.md" }));
    fireEvent.click(within(dialog).getByRole("radio", { name: "7 days" }));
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
    fireEvent.click(within(dialog).getByRole("button", { name: /New share/ }));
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
  ])("%s draws the Rotate line", async (_label, answer) => {
    gatewayWith([shareRow()], { "shares.get": () => answer });
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.querySelector("[data-share-link-unavailable]")).not.toBeNull());
    expect(dialog.textContent).toContain("This link cannot be shown. Rotate makes a new one.");
  });

  it("Rotate asks first and shows the new link", async () => {
    gatewayWith([shareRow()], { "shares.rotate": () => ({ ok: true, share: shareRow(), link: NEW_LINK }) });
    const dialog = await openDialog();
    await within(dialog).findByText(LINK);
    fireEvent.click(within(dialog).getByRole("button", { name: "Rotate link" }));
    expect(state.gateway.calls("shares.rotate")).toHaveLength(0);
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("The old link stops working at once");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Rotate" }));
    });
    expect(await within(dialog).findByText(NEW_LINK)).toBeTruthy();
  });

  it("End asks first, then ends", async () => {
    gatewayWith([shareRow()]);
    await openDialog();
    await screen.findByText(LINK);
    fireEvent.click(screen.getByRole("button", { name: "End share" }));
    expect(state.gateway.calls("shares.end")).toHaveLength(0);
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("Every member is told");
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "End share" }));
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
  it("a member's dialog has Leave and no End, Rotate or Remove", async () => {
    gatewayWith([shareRow({ role: "member", members: [memberRow({ isOwner: true }), memberRow({ participantId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", isSelf: true })] })]);
    const dialog = await openDialog();
    await within(dialog).findByRole("button", { name: "Leave" });
    expect(within(dialog).queryByRole("button", { name: "End share" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Rotate link" })).toBeNull();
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
    fireEvent.click(within(invite).getByRole("radio", { name: "1 day" }));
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
