/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Public links on the Sharing page: shares of kind `agent`, managed through
 * `shares.*` (private-repo/1p/plans/shared-documents/ D29), against a gateway double.
 *
 * What is worth pinning is what the page must NOT do. It must not offer to
 * open an agent the roster has not said runs here, or one that is not in the
 * jail. It must not render a null limit as a number. It must not claim an
 * address it was not given, and it must say, before any click, that a
 * visitor's chat is kept until somebody deletes it when no retention window was
 * chosen (operator ruling, 2026-09-20). And every act goes through the share
 * RPCs by share id, never the retired `a2a.open.*` methods.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, on: () => () => {} },
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastMessage: vi.fn(),
    copied: vi.fn(),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError, message: h.toastMessage },
}));

vi.mock("@/lib/copy-text", () => ({ copyText: h.copied }));

/** One of each case the eligibility gate tells apart: jailed local, local, imported, unclassified. */
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "greeter", name: "Greeter", isDefault: false, sessions: { count: 0 }, executionKind: "embedded", sandbox: true },
    { id: "researcher", name: "Researcher", isDefault: false, sessions: { count: 0 }, executionKind: "embedded" },
    { id: "a2a:peer_1:planner", name: "Planner", isDefault: false, sessions: { count: 0 }, executionKind: "a2a" },
    { id: "undescribed", name: "Undescribed", isDefault: false, sessions: { count: 0 }, sandbox: true },
  ],
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import Connections from "@/pages/Connections";

const NOW = Date.now();

function publication(publicationId: string, hostAgentId: string, displayName: string) {
  return { publicationId, hostPeerId: "peer_self", hostAgentId, isLocal: true, displayName, createdAtMs: NOW - 3_600_000 };
}

const GREETER = publication("pub_greeter", "greeter", "Greeter");
const RESEARCHER = publication("pub_researcher", "researcher", "Researcher");
const UNDESCRIBED = publication("pub_undescribed", "undescribed", "Undescribed");

const GUARDS = {
  turnsPerMinutePerConversation: 30,
  newConversationsPerHourPerAddress: 120,
  concurrentConversations: 500,
  newConversationsPerMinute: 120,
  turnsPerMinute: 600,
  concurrentStreams: 500,
  concurrentStreamsPerAddress: 8,
  roundTripCeiling: 64,
  streamDeadlineMs: 300_000,
};

const NO_LIMITS_CAPS = { ...GUARDS, turnsPerConversation: null, dailyAllowance: null, retentionDays: null };

/** The `agent` slot as `runtime/src/a2a/open/share-view.ts` answers it. */
const LINK = {
  publicationId: "pub_greeter",
  hostAgentId: "greeter",
  state: "open",
  hasLink: true,
  caps: NO_LIMITS_CAPS,
  counters: { conversations: 4, turnsUsed: 37, refusals: 2, lastRefusalReason: "publication_suspended" },
  originAllowlist: [],
  originAllowlistUnreadable: false,
  restoreWithheldTools: false,
  eligible: true,
  openedAtMs: NOW - 600_000,
  createdAtMs: NOW - 600_000,
  updatedAtMs: NOW - 600_000,
};

function agentShare(shareId: string, slot: Record<string, unknown>) {
  return {
    shareId,
    kind: "agent",
    role: "owner",
    state: "active",
    name: "Greeter",
    sessionKey: null,
    askedFromSessionKey: null,
    agentId: String(slot.hostAgentId),
    ownerHost: "ours.example",
    expiresAt: null,
    hasLink: slot.hasLink === true,
    showPresence: true,
    members: [],
    documents: [],
    pendingRequests: 0,
    rev: 1,
    createdAt: NOW - 600_000,
    agent: slot,
  };
}

const SHARE = agentShare("share_greeter", LINK);

type Answer = { ok: true; payload: unknown } | { ok: false; error: { code: string; message: string } };

let lists: Record<string, unknown>;
let answers: Record<string, Answer>;

function methodsCalled(): string[] {
  return h.request.mock.calls.map((call) => call[0] as string);
}

function paramsFor(method: string): Record<string, unknown> | undefined {
  const call = h.request.mock.calls.find((entry) => entry[0] === method);
  return call?.[1] as Record<string, unknown> | undefined;
}

function shares(...rows: unknown[]) {
  lists["shares.list"] = { ok: true, shares: rows };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/agent-sharing"]}>
      <Connections />
    </MemoryRouter>,
  );
}

function section(): HTMLElement {
  return screen.getByRole("region", { name: "Shared by you" });
}

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockReset();
  h.toastError.mockReset();
  h.copied.mockReset();
  answers = {};
  lists = {
    "a2a.publication.list": { publications: [GREETER, RESEARCHER, UNDESCRIBED] },
    "a2a.pair.list": { requests: [], peers: [], publications: [] },
    "a2a.peer.list": { peers: [], grants: [] },
    "a2a.imported.list": { imported: [], peers: [], publications: [] },
    "shares.list": { ok: true, shares: [] },
    "shares.requests.list": { ok: true, requests: [] },
  };
  h.request.mockImplementation(async (method: string) => {
    if (answers[method]) return answers[method];
    if (lists[method]) return { ok: true, payload: lists[method] };
    return { ok: true, payload: { ok: true } };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("opening a public link", () => {
  it("offers only a published agent the roster says runs here and is in the jail", async () => {
    renderPage();
    const block = await waitFor(() => section());
    const offered = within(block).getAllByRole("button", { name: /Open to anyone/ });
    expect(offered).toHaveLength(1);
    expect(offered[0]?.closest("li")).toHaveTextContent("Greeter");
    expect(offered[0]?.closest("li")?.querySelector("img")).not.toBeNull();
    expect(within(block).queryByText("Researcher")).toBeNull();
    expect(within(block).queryByText("Undescribed")).toBeNull();
  });

  it("offers nothing for an agent whose sharing was stopped, or one that already has a link", async () => {
    lists["a2a.publication.list"] = { publications: [{ ...GREETER, shared: false }, RESEARCHER] };
    renderPage();
    const block = await waitFor(() => section());
    expect(within(block).queryByRole("button", { name: /Open to anyone/ })).toBeNull();

    cleanup();
    lists["a2a.publication.list"] = { publications: [GREETER] };
    shares(SHARE);
    renderPage();
    await waitFor(() => expect(document.querySelector(`[data-a2a-open="${LINK.publicationId}"]`)).not.toBeNull());
    expect(within(section()).queryByRole("button", { name: /Open to anyone/ })).toBeNull();
  });

  it("says a visitor's chat is kept until deleted BEFORE anything is clicked", async () => {
    renderPage();
    const block = await waitFor(() => section());
    fireEvent.click(within(block).getAllByRole("button", { name: /Open to anyone/ })[0]!);
    expect(within(block).getByText(/You chose no limits\./)).toBeInTheDocument();
    expect(within(block).getByText(/visitors' chats are kept until you delete them/)).toBeInTheDocument();
    expect(methodsCalled()).not.toContain("shares.create");
  });

  it("opens through shares.create with the agent kind and exactly what was answered, and shows the link from the result", async () => {
    answers["shares.create"] = {
      ok: true,
      payload: { ok: true, share: SHARE, link: "https://ours.example/__a2a__/open/tok" },
    };
    renderPage();
    const block = await waitFor(() => section());
    fireEvent.click(within(block).getAllByRole("button", { name: /Open to anyone/ })[0]!);
    fireEvent.change(within(block).getByLabelText("Turns a day"), { target: { value: "250" } });
    fireEvent.click(within(block).getByRole("button", { name: "Open the link" }));

    await waitFor(() => expect(methodsCalled()).toContain("shares.create"));
    expect(paramsFor("shares.create")).toEqual({
      kind: "agent",
      publicationId: "pub_greeter",
      terms: { dailyAllowance: 250, turnsPerConversation: null, retentionDays: null },
    });
    await waitFor(() => expect(within(section()).getByText("https://ours.example/__a2a__/open/tok")).toBeInTheDocument());
    expect(methodsCalled().some((method) => method.startsWith("a2a.open."))).toBe(false);
  });

  it("offers an agent whose earlier open never finished again, and lists no link for it", async () => {
    shares(agentShare("share_half", { ...LINK, state: "pending", hasLink: false }));
    renderPage();
    const block = await waitFor(() => section());
    await waitFor(() => expect(within(block).getByRole("button", { name: /Open to anyone/ })).toBeInTheDocument());
    expect(document.querySelector("[data-a2a-open]")).toBeNull();
  });

  it("keeps a refusal on screen in the page's words for its code", async () => {
    answers["shares.create"] = { ok: true, payload: { ok: false, code: "not_sandboxed", message: "nope" } };
    renderPage();
    const block = await waitFor(() => section());
    fireEvent.click(within(block).getAllByRole("button", { name: /Open to anyone/ })[0]!);
    fireEvent.click(within(block).getByRole("button", { name: "Open the link" }));
    await waitFor(() =>
      expect(within(section()).getByRole("alert")).toHaveTextContent(
        "That agent has to run in a sandbox before it can be shared.",
      ),
    );
  });
});

describe("a public link on Shared by you", () => {
  it("draws live and suspended links with their agent's name and face, and no confirm step", async () => {
    shares(SHARE, agentShare("share_other", { ...LINK, publicationId: "pub_undescribed", hostAgentId: "undescribed", state: "suspended" }));
    lists["a2a.publication.list"] = { publications: [{ ...GREETER, displayName: undefined }, RESEARCHER, UNDESCRIBED] };
    renderPage();
    await waitFor(() => expect(document.querySelectorAll("[data-a2a-open]")).toHaveLength(2));
    const row = document.querySelector(`[data-a2a-open="${LINK.publicationId}"]`) as HTMLElement;
    expect(row).toHaveTextContent("Greeter");
    expect(row).not.toHaveTextContent("greeter");
    expect(row.querySelector("img")?.getAttribute("src")).toMatch(/^\/__avatars__\/generated\//);
    expect(within(section()).queryByRole("button", { name: /Confirm/ })).toBeNull();
    expect(section().querySelector('[data-a2a-open-state="suspended"]')).toHaveTextContent(/^Suspended/);
  });

  it("shows the counters, words the last refusal and never renders a limit nobody set as a number", async () => {
    shares(SHARE);
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-a2a-open]")).not.toBeNull());
    const row = document.querySelector("[data-a2a-open]") as HTMLElement;
    expect(row.querySelector('[data-a2a-open-counter="conversations"]')).toHaveTextContent("4");
    expect(row.querySelector('[data-a2a-open-counter="turns"]')).toHaveTextContent("37");
    expect(row.querySelector('[data-a2a-open-counter="refusals"]')).toHaveTextContent("2");
    expect(row).toHaveTextContent(/Last time, because the link is suspended/);
    expect(within(row).getByText(/no daily turn allowance/)).toBeInTheDocument();
    expect(within(row).queryByText(/0 turns a day/)).toBeNull();
  });

  it("withholds Resume from a link whose agent has left the jail, with the reason", async () => {
    shares(agentShare("share_greeter", { ...LINK, state: "suspended", eligible: false, suspensionReason: "not_sandboxed" }));
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-a2a-open]")).not.toBeNull());
    expect(within(section()).getByRole("button", { name: /Resume/ })).toBeDisabled();
    expect(within(section()).getByText(/suspended itself because the agent is no longer sandboxed/)).toBeInTheDocument();
  });

  it("is a row on the list of what is shared now, with Copy link and Stop sharing, and its settings below", async () => {
    shares(SHARE);
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-a2a-open]")).not.toBeNull());
    const row = document.querySelector('[data-share-row="share_greeter"]') as HTMLElement;
    expect(screen.getByRole("region", { name: "Shared now" })).toContainElement(row);
    expect(row).toHaveTextContent("Public link by you");
    expect(within(row).getByRole("button", { name: "Stop sharing" })).toBeInTheDocument();
    // The settings card keeps what only a public link has; sharing it is the row's job.
    const card = document.querySelector("[data-a2a-open]") as HTMLElement;
    expect(within(card).getByRole("button", { name: /Change limits/ })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Copy link|Close|New address/ })).toBeNull();
  });

  it("copies the link through shares.get, and says to rotate when it cannot be shown", async () => {
    shares(SHARE);
    answers["shares.get"] = { ok: true, payload: { ok: true, share: SHARE, requests: [], link: "https://ours.example/__a2a__/open/again" } };
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-a2a-open]")).not.toBeNull());
    fireEvent.click(within(section()).getByRole("button", { name: /Copy link/ }));
    await waitFor(() => expect(h.copied).toHaveBeenCalledWith("https://ours.example/__a2a__/open/again", "Address"));
    expect(paramsFor("shares.get")).toEqual({ shareId: "share_greeter" });

    answers["shares.get"] = { ok: true, payload: { ok: true, share: SHARE, requests: [], linkUnavailable: true } };
    fireEvent.click(within(section()).getByRole("button", { name: /Copy link/ }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.stringMatching(/New address gives a new one/)));
  });

  it("suspends, rotates after asking and stops sharing after asking, each through the share RPCs by share id", async () => {
    shares(SHARE);
    answers["shares.rotate"] = {
      ok: true,
      payload: { ok: true, share: SHARE, link: "https://ours.example/__a2a__/open/new", endedConversations: 4 },
    };
    answers["shares.end"] = { ok: true, payload: { ok: true, share: { ...SHARE, state: "ended" } } };
    renderPage();
    await waitFor(() => expect(document.querySelector("[data-a2a-open]")).not.toBeNull());

    fireEvent.click(within(section()).getByRole("button", { name: /Suspend/ }));
    await waitFor(() => expect(paramsFor("shares.update")).toEqual({ shareId: "share_greeter", agent: { suspended: true } }));

    fireEvent.keyDown(within(section()).getByRole("button", { name: /^More for/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "New address" }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent(/every conversation it is carrying ends/);
    expect(methodsCalled()).not.toContain("shares.rotate");
    fireEvent.click(within(ask).getByRole("button", { name: "New address" }));
    await waitFor(() => expect(paramsFor("shares.rotate")).toEqual({ shareId: "share_greeter" }));
    await waitFor(() => expect(within(section()).getByText("https://ours.example/__a2a__/open/new")).toBeInTheDocument());

    fireEvent.click(within(section()).getByRole("button", { name: "Stop sharing" }));
    const close = await screen.findByRole("alertdialog");
    expect(close).toHaveTextContent(/stops working for good/);
    fireEvent.click(within(close).getByRole("button", { name: "Stop sharing" }));
    await waitFor(() => expect(paramsFor("shares.end")).toEqual({ shareId: "share_greeter" }));
  });

  it("reads every share with no session and never asks for a token", async () => {
    renderPage();
    await waitFor(() => expect(methodsCalled()).toContain("shares.list"));
    expect(paramsFor("shares.list")).toEqual({});
    expect(methodsCalled().some((method) => method.startsWith("a2a.open."))).toBe(false);
  });
});
