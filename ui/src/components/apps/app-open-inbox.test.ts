import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import { resetInboxPanelForTests, useInboxPanelState } from "@/lib/inbox/inbox-open";
import { APP_WINDOW_OPEN_MESSAGE, openFromAppWindow, openInThisWindow, readAppWindowOpen } from "./app-open-actions";
import { appOpenPath, createAppOpener, pageOpenCheck, readAppOpen } from "./app-open";

/**
 * An app asking its page to open the operator's Inbox (`open("inbox", entryId | "")`): Live arc's "is waiting on"
 * lines open their ask there, since the Inbox left Live arc for its own page. The page reads the ask as strictly as
 * any other: an entry id of the Inbox's own shape, or "" for the list, and nothing else. It opens the panel over the
 * page (`openInbox`), which reads with the page's own connection, so the app learns nothing and reaches nothing.
 */

const open = (ref: unknown, extra: Record<string, unknown> = {}) => ({ t: "open", kind: "inbox", ref, ...extra });

afterEach(() => {
  resetInboxPanelForTests();
});

describe("an app's ask to open the Inbox, as the page reads it", () => {
  it.each(["", "op_42", "req:1.v2", "a2a-996d3b00", "X".repeat(128)])("takes %j", (ref) => {
    expect(readAppOpen(open(ref))).toEqual({ kind: "inbox", ref });
  });

  it.each([
    ["a path", "../admin"],
    ["a slash", "op/42"],
    ["a query", "op?x=1"],
    ["a fragment", "op#x"],
    ["a space", "op 42"],
    ["a leading dot", ".op"],
    ["a scheme", "javascript:alert(1)"],
    ["an encoded slash", "op%2F42"],
    ["a line break", "op\n42"],
    ["a bidi override", "op‮42"],
    ["129 characters", "X".repeat(129)],
    ["the History tab's name", "history"],
    ["the Others tab's name, in capitals", "OTHERS"],
  ])("refuses an id with %s", (_why, ref) => {
    expect(readAppOpen(open(ref))).toBeNull();
  });

  it.each([
    ["a number", 42],
    ["null", null],
    ["an object", { id: "op_42" }],
  ])("refuses an id that is %s", (_why, ref) => {
    expect(readAppOpen(open(ref))).toBeNull();
  });

  it("refuses a draft, or any other field, with the Inbox", () => {
    expect(readAppOpen(open("op_42", { draft: "yes" }))).toBeNull();
    expect(readAppOpen(open("op_42", { projectId: "proj-b" }))).toBeNull();
    expect(readAppOpen(open("", { path: "/admin" }))).toBeNull();
  });

  it("is allowed without asking the page's connection anything: the Inbox is the person's own", async () => {
    const uiRequest = vi.fn(async (): Promise<ResponseFrame> => ({ type: "res", id: "1", ok: false }));
    const check = pageOpenCheck(uiRequest, "proj-a", { allowAllProjects: () => false });
    await expect(check({ kind: "inbox", ref: "op_42" })).resolves.toBe(true);
    await expect(check({ kind: "inbox", ref: "" })).resolves.toBe(true);
    expect(uiRequest).not.toHaveBeenCalled();
  });

  it("goes to the Inbox page's own address from an app's window with no Arc window behind it", () => {
    expect(appOpenPath({ kind: "inbox", ref: "op_42" })).toBe("/inbox/op_42");
    expect(appOpenPath({ kind: "inbox", ref: "req:1.v2" })).toBe("/inbox/req%3A1.v2");
    expect(appOpenPath({ kind: "inbox", ref: "" })).toBe("/inbox");
  });
});

describe("opening the Inbox an app asked for", () => {
  it("opens the panel over this window, on the entry or on its list, and moves the page nowhere", () => {
    const panel = renderHook(() => useInboxPanelState());
    const navigate = vi.fn();
    act(() => openInThisWindow({ kind: "inbox", ref: "op_42" }, navigate));
    expect([panel.result.current.open, panel.result.current.entryId]).toEqual([true, "op_42"]);
    act(() => openInThisWindow({ kind: "inbox", ref: "" }, navigate));
    expect([panel.result.current.open, panel.result.current.entryId]).toEqual([true, null]);
    expect(navigate).not.toHaveBeenCalled();
  });

  // Mai, 17 Dec 2026: on a narrow screen Live arc's "Open Inbox" opens the Inbox page, not the panel.
  it("on a phone, goes to the Inbox page, on the entry or its list, and opens no panel", () => {
    const panel = renderHook(() => useInboxPanelState());
    const navigate = vi.fn();
    act(() => openInThisWindow({ kind: "inbox", ref: "" }, navigate, window, undefined, { phone: true }));
    act(() => openInThisWindow({ kind: "inbox", ref: "req:1.v2" }, navigate, window, undefined, { phone: true }));
    expect(navigate.mock.calls).toEqual([["/inbox"], ["/inbox/req%3A1.v2"]]);
    expect(panel.result.current.open).toBe(false);
    // Not a phone: the panel, as before.
    act(() => openInThisWindow({ kind: "inbox", ref: "" }, navigate, window, undefined, { phone: false }));
    expect([panel.result.current.open, navigate.mock.calls.length]).toEqual([true, 2]);
  });

  it("from an app's own window, hands the ask to the Arc window that opened it, else opens the Inbox page in a new tab", () => {
    const opener = { closed: false, location: { origin: "https://arc.example.com" }, postMessage: vi.fn(), focus: vi.fn() };
    const win = { opener, location: { origin: "https://arc.example.com" }, open: vi.fn() } as unknown as Window;
    openFromAppWindow({ kind: "inbox", ref: "op_42" }, win);
    expect(opener.postMessage).toHaveBeenCalledWith({ type: APP_WINDOW_OPEN_MESSAGE, ask: { kind: "inbox", ref: "op_42" } }, "https://arc.example.com");
    const alone = { opener: null, location: { origin: "https://arc.example.com" }, open: vi.fn() } as unknown as Window & { open: ReturnType<typeof vi.fn> };
    openFromAppWindow({ kind: "inbox", ref: "" }, alone);
    expect(alone.open).toHaveBeenCalledWith("/inbox", "_blank");
  });

  it("the Arc window reads a handed-on Inbox ask as strictly as the port does", () => {
    const from = (ask: unknown) =>
      readAppWindowOpen(new MessageEvent("message", { origin: "https://arc.example.com", source: window, data: { type: APP_WINDOW_OPEN_MESSAGE, ask } }), "https://arc.example.com");
    expect(from({ kind: "inbox", ref: "op_42" })).toEqual({ kind: "inbox", ref: "op_42" });
    expect(from({ kind: "inbox", ref: "../admin" })).toBeNull();
    expect(from({ kind: "inbox", ref: "history" })).toBeNull();
  });

  it("opens only on the person's hand in this app, as every other ask", async () => {
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    const opened: unknown[] = [];
    const ask = { kind: "inbox", ref: "op_42" } as const;
    let clock = 0;
    const deps = { check: async () => true, open: (taken: unknown) => opened.push(taken), now: () => (clock += 2000) };
    createAppOpener({ ...deps, inFrame: () => true, active: () => false })(ask);
    createAppOpener({ ...deps, inFrame: () => false, active: () => true })(ask);
    await flush();
    expect(opened).toEqual([]);
    createAppOpener({ ...deps, inFrame: () => true, active: () => true })(ask);
    await flush();
    expect(opened).toEqual([ask]);
  });
});
