/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > Communications > Phone lines, rendered against a gateway double that
 * answers the runtime's phoneLine.* methods from fixtures. The cases worth
 * guarding are the silent ones: a URL that cannot be copied, a call whose
 * outcome reads as nothing, a page that never asks for its next cursor, a
 * Hang up that reaches the wrong chat, a page the sidebar cannot reach.
 */

const h = vi.hoisted(() => {
  // 4 Sep 2026, 14:30 local: every fixture time is relative to this.
  const FIXED_NOW = new Date(2026, 8, 4, 14, 30, 0).getTime();
  const request = vi.fn();
  return {
    FIXED_NOW,
    request,
    // ONE object for the life of the module: the real useGateway returns the
    // context value, and a double rebuilt per render would re-run the mount
    // effect on every commit and refetch forever.
    gateway: { request },
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastMessage: vi.fn(),
    writeText: vi.fn(async () => undefined),
    openWithPrompt: vi.fn(),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: h.openWithPrompt }),
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError, message: h.toastMessage },
}));

vi.mock("@/hooks/useNow", () => ({
  useNow: () => new Date(h.FIXED_NOW),
}));

import AdminPhoneLines, { PHONE_LINES_DESCRIPTION, PHONE_LINES_UNAVAILABLE_MESSAGE } from "@/pages/admin/AdminPhoneLines";
import {
  NO_PHONE_CALLS_MESSAGE,
  NO_PHONE_LINES_HINT,
  NO_PHONE_LINES_MESSAGE,
} from "@/components/phone-lines/PhoneLinesSections";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

const LINE = {
  lineId: "line_aaaaaaaaaaaa",
  agentId: "main",
  name: "Front desk",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447700900000"],
  keyPrefix: "ek_abcdefghi…",
  status: "ready",
  keyRef: "vault:{item-key}",
  webhookSecretRef: "vault:{item-secret}",
  controlActions: ["say", "end"],
  control: { url: "{{controlUrl}}", actions: { say: { type: "say" }, end: { type: "end-call" } } },
  flushToken: "<flush />",
  callerChats: "per-caller",
  bindings: [{ number: "+442079460123", chat: "main" }],
  modelUrl: "https://tenant.example.test/v1",
  webhookUrl: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
  createdAt: "2026-09-03T10:00:00.000Z",
};

const LEGACY_LINE = {
  lineId: "line_bbbbbbbbbbbb",
  agentId: "second",
  provider: "vapi",
  mode: "brain",
  numbers: [],
  operatorNumbers: [],
  keyPrefix: "ek_zzzzzzzzz…",
  status: "re-register",
  reason: "This line was registered before its secrets moved to the vault; remove it and register it again.",
  controlActions: [],
  callerChats: "per-call",
  bindings: [],
};

const LIVE_SESSION_KEY = "agent:main:telephony:line_aaaaaaaaaaaa:direct:+447700900001";

const CALLS_PAGE_1 = {
  calls: [
    {
      id: "call_live",
      providerCallId: "vapi-1",
      lineId: LINE.lineId,
      lineName: "Front desk",
      direction: "inbound",
      from: "+447700900001",
      to: "+442079460000",
      startedAt: h.FIXED_NOW - 95_000,
      lastTurnAt: h.FIXED_NOW - 5_000,
      sessionKey: LIVE_SESSION_KEY,
      live: true,
    },
    {
      id: "call_done",
      providerCallId: "vapi-2",
      lineId: LINE.lineId,
      lineName: "Front desk",
      direction: "outbound",
      from: "+442079460000",
      to: "+447700900002",
      startedAt: h.FIXED_NOW - 25 * 3_600_000,
      endedAt: h.FIXED_NOW - 25 * 3_600_000 + 272_000,
      durationMs: 272_000,
      outcome: "operator-hung-up",
      sessionKey: "agent:main:main",
      live: false,
    },
    {
      id: "call_webhook",
      providerCallId: "vapi-3",
      lineId: LINE.lineId,
      lineName: "Front desk",
      direction: "inbound",
      from: "+447700900003",
      to: "+442079460000",
      startedAt: new Date(2026, 7, 30, 9, 5, 0).getTime(),
      endedAt: new Date(2026, 7, 30, 9, 6, 5).getTime(),
      durationMs: 65_000,
      outcome: "provider-ended",
      providerReason: "twilio-connection-failed",
      sessionKey: "agent:main:telephony:line_aaaaaaaaaaaa:direct:+447700900003",
      live: false,
    },
  ],
  nextCursor: "cursor-1",
};

const CALLS_PAGE_2 = {
  calls: [
    {
      id: "call_old",
      providerCallId: "vapi-4",
      lineId: LINE.lineId,
      lineName: "Front desk",
      direction: "inbound",
      from: "+447700900004",
      to: "+442079460000",
      startedAt: new Date(2025, 11, 24, 18, 0, 0).getTime(),
      endedAt: new Date(2025, 11, 24, 18, 3, 0).getTime(),
      durationMs: 180_000,
      outcome: "idle",
      sessionKey: "agent:main:telephony:line_aaaaaaaaaaaa:direct:+447700900004",
      live: false,
    },
  ],
};

type Fixture = {
  lines?: unknown[];
  pages?: Record<string, unknown>;
  overrides?: Record<string, unknown | ((params: Record<string, unknown>) => unknown)>;
};

function arm(fixture: Fixture = {}) {
  const lines = fixture.lines ?? [LINE, LEGACY_LINE];
  const pages = fixture.pages ?? { "": CALLS_PAGE_1, "cursor-1": CALLS_PAGE_2 };
  h.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    const override = fixture.overrides?.[method];
    if (override !== undefined) {
      return typeof override === "function" ? override(params) : override;
    }
    if (method === "phoneLine.list") return { ok: true, payload: { lines } };
    if (method === "phoneLine.calls") {
      const cursor = typeof params.cursor === "string" ? params.cursor : "";
      return { ok: true, payload: pages[cursor] ?? { calls: [] } };
    }
    if (method === "phoneLines.pin.status") {
      return { ok: true, payload: { set: false, hasOperatorNumbers: lines.length > 0 } };
    }
    return { ok: true, payload: {} };
  });
}

function requestsFor(method: string) {
  return h.request.mock.calls.filter((call) => call[0] === method).map((call) => call[1] as Record<string, unknown>);
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/phone-lines"]}>
      <AdminPhoneLines />
    </MemoryRouter>,
  );
}

/** What a line's row says beside one of its facts ("Key", "Your numbers"). */
function fact(item: HTMLElement, term: string): string {
  const dt = within(item).getByText(term, { selector: "dt" });
  return dt.nextElementSibling?.textContent ?? "";
}

async function dataRows() {
  const table = await screen.findByRole("table", { name: "Recent calls" });
  return { table, rows: within(table).getAllByRole("row").slice(1) };
}

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockClear();
  h.toastError.mockClear();
  h.toastMessage.mockClear();
  h.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: h.writeText },
  });
  // jsdom has no IntersectionObserver; the sentinel hook needs one to exist.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  arm();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the page's place in Admin", () => {
  it("sits under Communications right after Connections, which took Messaging in, with its route and its title", () => {
    const connections = ADMIN_NAV.find((node) => node.key === "admin-connections");
    const keys = (connections?.children ?? []).map((child) => child.key);
    expect(keys.indexOf("admin-phone-lines")).toBe(keys.indexOf("admin-external-connections") + 1);
    const entry = connections?.children?.find((child) => child.key === "admin-phone-lines");
    expect(entry).toMatchObject({ to: "/admin/phone-lines", label: "Phone lines" });
    expect(readFileSync("src/App.tsx", "utf8")).toContain('path="/admin/phone-lines"');
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/phone-lines": { title: "Phone lines"');
  });

  it("renders the standard page header with the title, its one line and a refresh action", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Phone lines" })).toBeInTheDocument();
    expect(screen.getByText(PHONE_LINES_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^refresh$/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Lines" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Calls" })).toBeInTheDocument();
  });
});

describe("the lines", () => {
  it("lists each line's facts, never a secret, and copies its URLs", async () => {
    renderPage();
    const list = await screen.findByRole("list", { name: "Phone lines" });
    // The rows are the list's own items; a line's number rules are a list inside its row.
    const items = within(list).getAllByRole("listitem").filter((item) => item.parentElement === list);
    expect(items).toHaveLength(2);

    const front = items[0];
    expect(within(front).getByRole("heading", { name: "Front desk" })).toBeInTheDocument();
    expect(within(front).getByText("Ready")).toBeInTheDocument();
    expect(within(front).getByText("vapi · answered by agent main")).toBeInTheDocument();
    expect(fact(front, "Line numbers")).toBe("+442079460000");
    expect(fact(front, "Your numbers")).toBe("+447700900000");
    expect(fact(front, "Callers")).toBe("One chat per caller, continued on every call");
    expect(fact(front, "Number rules")).toBe("+442079460123 to the main chat");
    expect(fact(front, "Key")).toBe("ek_abcdefghi…");
    expect(fact(front, "Live control")).toBe("say, end");
    expect(fact(front, "Flush token")).toBe("<flush />");
    expect(within(front).getByText(LINE.modelUrl)).toBeInTheDocument();
    expect(within(front).getByText(LINE.webhookUrl)).toBeInTheDocument();
    // The vault references are the runtime's, not the page's: nothing here shows them.
    expect(front.textContent).not.toContain("vault:{");

    const legacy = items[1];
    expect(within(legacy).getByRole("heading", { name: "line_bbbbbbbbbbbb" })).toBeInTheDocument();
    expect(within(legacy).getByText("Needs re-registering")).toBeInTheDocument();
    expect(within(legacy).getByText(LEGACY_LINE.reason)).toBeInTheDocument();
    expect(fact(legacy, "Line numbers")).toBe("No number recorded");
    expect(fact(legacy, "Callers")).toBe("A new chat for every call");
    expect(fact(legacy, "Live control")).toContain("No control recipe");
    expect(legacy).toHaveTextContent("no public address");

    fireEvent.click(within(front).getByRole("button", { name: "Copy Model URL" }));
    await waitFor(() => expect(h.writeText).toHaveBeenCalledWith(LINE.modelUrl));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Model URL copied"));
    fireEvent.click(within(front).getByRole("button", { name: "Copy Webhook URL" }));
    await waitFor(() => expect(h.writeText).toHaveBeenCalledWith(LINE.webhookUrl));
  });

  it("shows one honest sentence and the skill to load when no line exists", async () => {
    arm({ lines: [], pages: { "": { calls: [] } } });
    renderPage();
    expect(await screen.findByText(NO_PHONE_LINES_MESSAGE)).toBeInTheDocument();
    expect(screen.getByText(NO_PHONE_LINES_HINT)).toBeInTheDocument();
    expect(screen.getByText(NO_PHONE_CALLS_MESSAGE)).toBeInTheDocument();
  });

  it("says so when the runtime has no phone-line methods, and shows neither block", async () => {
    arm({
      overrides: {
        "phoneLine.list": { ok: false, error: { message: "unknown method: phoneLine.list" } },
        "phoneLine.calls": { ok: false, error: { message: "unknown method: phoneLine.calls" } },
      },
    });
    renderPage();
    expect(await screen.findByText(PHONE_LINES_UNAVAILABLE_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Calls" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Lines" })).not.toBeInTheDocument();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("shows the runtime's own message when the list fails for another reason", async () => {
    arm({ overrides: { "phoneLine.list": { ok: false, error: { message: "phone line store unavailable" } } } });
    renderPage();
    expect(await screen.findByText("phone line store unavailable")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load the phone lines");
    const lists = requestsFor("phoneLine.list").length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(requestsFor("phoneLine.list").length).toBe(lists + 1));
  });

  it("runs the test and lists every check with its verdict", async () => {
    arm({
      overrides: {
        "phoneLine.test": {
          ok: true,
          payload: {
            lineId: LINE.lineId,
            ok: false,
            checks: [
              { check: "public URL", ok: true, detail: "https://tenant.example.test/v1 and the webhook" },
              { check: "line key", ok: false, detail: "ek_abcdefghi… revoked or expired; register a new line" },
            ],
          },
        },
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test Front desk" }));
    const results = await screen.findByRole("list", { name: "Test results for Front desk" });
    const checks = within(results).getAllByRole("listitem");
    expect(checks).toHaveLength(2);
    expect(checks[0]).toHaveTextContent("Passed: public URL");
    expect(checks[1]).toHaveTextContent("Failed: line key");
    expect(checks[1]).toHaveTextContent("revoked or expired");
    expect(screen.getByText("1 of 2 checks failed.")).toBeInTheDocument();
    expect(requestsFor("phoneLine.test")).toEqual([{ lineId: LINE.lineId }]);
    // The verdict is announced through the always-mounted status region.
    const statuses = screen.getAllByRole("status");
    expect(statuses.some((node) => node.textContent?.includes("1 of 2 checks failed"))).toBe(true);
  });

  it("removes a line only after the confirmation, then re-reads the list", async () => {
    arm({ overrides: { "phoneLine.remove": { ok: true, payload: { removed: true, lineId: LINE.lineId } } } });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Remove Front desk" }));
    expect(requestsFor("phoneLine.remove")).toEqual([]);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Remove Front desk?");
    expect(dialog).toHaveTextContent("key is revoked at once");
    const listsBefore = requestsFor("phoneLine.list").length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove line" }));
    await waitFor(() => expect(requestsFor("phoneLine.remove")).toEqual([{ lineId: LINE.lineId, confirm: true }]));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Front desk removed; its key is revoked"));
    await waitFor(() => expect(requestsFor("phoneLine.list").length).toBe(listsBefore + 1));
  });

  it("opens the editor and sends only what changed", async () => {
    arm({
      overrides: {
        "phoneLine.update": (params: Record<string, unknown>) => ({
          ok: true,
          payload: { line: { ...LINE, name: params.name }, changed: ["name"] },
        }),
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Front desk" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Reception" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requestsFor("phoneLine.update")).toEqual([{ lineId: LINE.lineId, name: "Reception" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(h.toastSuccess).toHaveBeenCalledWith("Reception updated");
  });

  it("re-reads the lines and the calls when the tab regains focus", async () => {
    renderPage();
    await screen.findAllByText("Front desk");
    const lists = requestsFor("phoneLine.list").length;
    const calls = requestsFor("phoneLine.calls").length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(requestsFor("phoneLine.list").length).toBe(lists + 1));
    expect(requestsFor("phoneLine.calls").length).toBeGreaterThan(calls);
  });
});

describe("the calls", () => {
  it("lists them newest first in the ended card's words, with the live row's badge and Hang up", async () => {
    renderPage();
    const { rows } = await dataRows();
    expect(rows.length).toBeGreaterThanOrEqual(3);

    const live = rows[0];
    expect(live).toHaveAttribute("data-live");
    expect(within(live).getByText("Inbound from +447700900001")).toBeInTheDocument();
    expect(within(live).getByText("Today 14:28")).toBeInTheDocument();
    expect(within(live).getByText("1:35")).toBeInTheDocument();
    expect(live).toHaveTextContent("In progress");
    expect(within(live).getByText("Live")).toBeInTheDocument();
    expect(within(live).getByRole("link", { name: /open chat/i })).toHaveAttribute(
      "href",
      "/chat/agent/main/telephony/line_aaaaaaaaaaaa/direct/%2B447700900001",
    );

    const done = rows[1];
    expect(done).not.toHaveAttribute("data-live");
    expect(within(done).getByText("Outbound to +447700900002")).toBeInTheDocument();
    expect(within(done).getByText("Yesterday 13:30")).toBeInTheDocument();
    expect(within(done).getByText("4:32")).toBeInTheDocument();
    expect(done).toHaveTextContent("You hung up");
    expect(within(done).queryByRole("button", { name: /hang up/i })).not.toBeInTheDocument();
    expect(within(done).getByRole("link", { name: /open chat/i })).toHaveAttribute("href", "/chat/agent/main/main");

    const webhook = rows[2];
    expect(within(webhook).getByText("30 Aug 09:05")).toBeInTheDocument();
    expect(within(webhook).getByText("1:05")).toBeInTheDocument();
    expect(webhook).toHaveTextContent("Ended by the provider (twilio-connection-failed)");

    fireEvent.click(within(live).getByRole("button", { name: /hang up/i }));
    await waitFor(() => expect(requestsFor("phoneLine.end")).toEqual([{ sessionKey: LIVE_SESSION_KEY }]));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Hanging up"));
  });

  it("follows the cursor until the runtime hands out none, then offers no Load more", async () => {
    renderPage();
    await waitFor(() => expect(requestsFor("phoneLine.calls")).toHaveLength(2));
    expect(requestsFor("phoneLine.calls")).toEqual([{ limit: 50 }, { limit: 50, cursor: "cursor-1" }]);
    const rows = await waitFor(async () => {
      const found = await dataRows();
      expect(found.rows).toHaveLength(4);
      return found.rows;
    });
    expect(within(rows[3]).getByText("24 Dec 2025 18:00")).toBeInTheDocument();
    expect(rows[3]).toHaveTextContent("Ended after a silence");
    expect(screen.queryByRole("button", { name: "Load more calls" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("status").some((node) => node.textContent === "4 calls shown.")).toBe(true);
  });

  it("says the runtime's words when the hang-up is refused, and keeps the row", async () => {
    arm({
      overrides: {
        "phoneLine.end": {
          ok: false,
          error: { code: "phone_line_no_live_call", message: "No live telephone call on this chat." },
        },
      },
    });
    renderPage();
    const { rows } = await dataRows();
    fireEvent.click(within(rows[0]).getByRole("button", { name: /hang up/i }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("No live telephone call on this chat."));
    expect(within(rows[0]).getByRole("button", { name: /hang up/i })).toBeEnabled();
  });

  it("shows the calls sentence when the lines exist but nothing has called yet", async () => {
    arm({ pages: { "": { calls: [] } } });
    renderPage();
    expect(await screen.findByText(NO_PHONE_CALLS_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("shows the unset PIN banner, validates masked double entry, and sets the PIN via phoneLines.pin.set", async () => {
    arm({
      overrides: {
        "phoneLines.pin.status": { ok: true, payload: { set: false, hasOperatorNumbers: true } },
        "phoneLines.pin.set": { ok: true, payload: { set: true, updatedAt: Date.now() } },
      },
    });
    renderPage();
    expect(
      await screen.findByText("Calls from your numbers won't use owner tools until you set a phone PIN."),
    ).toBeInTheDocument();
    const pinInput = screen.getByLabelText(/^PIN$/i) as HTMLInputElement;
    const confirmInput = screen.getByLabelText(/Confirm PIN/i) as HTMLInputElement;
    expect(pinInput.type).toBe("password");
    expect(confirmInput.type).toBe("password");

    fireEvent.change(pinInput, { target: { value: "482910" } });
    fireEvent.change(confirmInput, { target: { value: "482911" } });
    fireEvent.click(screen.getByRole("button", { name: "Set PIN" }));
    expect(await screen.findByText("The two PIN entries do not match.")).toBeInTheDocument();
    expect(requestsFor("phoneLines.pin.set")).toEqual([]);

    fireEvent.change(confirmInput, { target: { value: "482910" } });
    fireEvent.click(screen.getByRole("button", { name: "Set PIN" }));
    await waitFor(() =>
      expect(requestsFor("phoneLines.pin.set")).toEqual([{ pin: "482910", confirmPin: "482910" }]),
    );
  });

  it("shows set and locked PIN states and confirms before removing the PIN", async () => {
    const lockedUntil = Date.now() + 30 * 60_000;
    arm({
      overrides: {
        "phoneLines.pin.status": {
          ok: true,
          payload: { set: true, updatedAt: Date.now() - 60_000, lockedUntil, hasOperatorNumbers: true },
        },
        "phoneLines.pin.clear": { ok: true, payload: { set: false, cleared: true } },
      },
    });
    renderPage();
    expect(await screen.findByText("Phone PIN is set")).toBeInTheDocument();
    expect(screen.getByText(/PIN checks are locked until/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Remove PIN/i }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove PIN" }));
    await waitFor(() => expect(requestsFor("phoneLines.pin.clear")).toEqual([{}]));
  });
});
