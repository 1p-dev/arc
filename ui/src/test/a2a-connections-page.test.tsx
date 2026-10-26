/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > Communications > Sharing, against a gateway double answering the
 * contract's fifteen methods from fixtures. The runtime handlers do not exist
 * yet, so the double IS the contract: every shape here is read off
 * `runtime/src/gateway/protocol/schema/a2a.ts`.
 *
 * What is worth pinning is the quiet stuff. A code must be asked for, never
 * listed. An empty box must reach the runtime rather than being refused here,
 * because the runtime is what decides an attempt costs. A refusal must be shown
 * in the runtime's own words, which is checked with a message containing no
 * English at all -- a page that matched on "expired" would pass a test written
 * in English and fail every operator who is not.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, on: () => () => {} },
    // Set in `beforeEach`, so one case can give an agent no picture.
    roster: [] as Array<Record<string, unknown>>,
    rosterRefresh: vi.fn(async () => undefined),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastMessage: vi.fn(),
    scrollIntoView: vi.fn(),
    // The project the person is in, as `ProjectContext` gives it. Null is the
    // page outside a project provider, which is what every older case sees.
    project: null as null | Record<string, unknown>,
  };
});

vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProjectOptional: () => h.project,
}));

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

// The roster as the gateway sends it: every row carries the execution kind it
// was classified with. The third row is the case that has no answer yet -- the
// gateway could not classify the id, or a health ping built the row -- and it
// is here because the publish picker used to read "not a2a" as "ours".
//
// The two described rows carry the avatar path the gateway builds for them:
// the agent's own file for one of ours, and the picture this installation
// imported and keeps for one that was shared with it.
const RESEARCHER_FACE = "/__avatars__/researcher?v=k1";
const PLANNER_FACE = "/__avatars__/shared/a2a%3Apeer_1%3Aplanner?v=k2";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => h.roster,
}));

// The refresh control reads the roster again once a refresh lands, because the
// roster is where the face lives.
vi.mock("@/monitors/instances", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/instances")>()),
  agentsMonitor: { refresh: h.rosterRefresh },
}));

// The picker's popover, rendered inline: the house pattern for driving a Radix
// popup in jsdom (see provider-operator-disable.test.tsx).
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import Connections from "@/pages/Connections";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { chatPathForSessionKey } from "@/lib/chat-routes";

const NOW = Date.now();

const PEER = {
  peerId: "peer_1",
  keyId: "key_abcdef0123456789",
  label: "Nordvik",
  isSelf: false,
  createdAtMs: NOW - 86_400_000,
};

/** This installation. Every peer list carries it, and an import's grantee is it. */
const SELF = {
  peerId: "peer_self",
  keyId: "key_self000000000000",
  isSelf: true,
  createdAtMs: NOW - 90_000_000,
};

const OUR_PUBLICATION = {
  publicationId: "pub_1",
  hostPeerId: "peer_self",
  hostAgentId: "researcher",
  isLocal: true,
  displayName: "Researcher",
  description: "Reads long documents.",
  // The two addresses a publication has: the link a person is sent, carrying
  // an unguessable token, and the protocol endpoint messages go to once there
  // is a grant.
  shareUrl: "https://ours.example/__a2a__/share/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  cardUrl: "https://ours.example/__a2a__/agent/researcher",
  createdAtMs: NOW - 3_600_000,
};

const THEIR_PUBLICATION = {
  publicationId: "pub_2",
  hostPeerId: "peer_1",
  hostAgentId: "planner",
  isLocal: false,
  displayName: "Planner",
  createdAtMs: NOW - 3_600_000,
};

const INCOMING = {
  requestId: "req_in",
  direction: "export" as const,
  granteePeerId: "peer_1",
  publicationId: "pub_1",
  attempts: 1,
  maxAttempts: 3,
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 300_000,
  holdsCode: false,
};

const OUTGOING = {
  requestId: "req_out",
  direction: "import" as const,
  // As the runtime writes it: the grantee of a request we started is US, and
  // it names NO publication. Nothing the other side said about itself is a row
  // until it has proved it holds the code, so the request carries where the
  // link led and the key that answered there, and that is all.
  granteePeerId: "peer_self",
  publicationId: "",
  askedOrigin: "https://theirs.example",
  askedKeyId: "f00dfeedf00dfeedf00dfeed",
  attempts: 0,
  maxAttempts: 3,
  createdAtMs: NOW - 30_000,
  expiresAtMs: NOW + 240_000,
  holdsCode: true,
};

const GRANT = {
  grantId: "grant_1",
  direction: "export" as const,
  granteePeerId: "peer_1",
  granteeKind: "peer" as const,
  publicationId: "pub_1",
  state: "active" as const,
  approvedAtMs: NOW - 3_000_000,
  createdAtMs: NOW - 3_100_000,
};

const IMPORTED = {
  localAgentId: "a2a:peer_1:planner",
  grantId: "grant_2",
  peerId: "peer_1",
  publicationId: "pub_2",
  dispatchable: false,
  reason: "no_transport" as const,
  createdAtMs: NOW - 1_000_000,
};

type Answer =
  | { ok: true; payload: unknown }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        /** The runtime's refusal token and whatever travelled with it. */
        details?: { reason?: string; detail?: string };
      };
    };

const LISTS: Record<string, unknown> = {
  "a2a.publication.list": { publications: [OUR_PUBLICATION, THEIR_PUBLICATION] },
  "a2a.pair.list": { requests: [INCOMING, OUTGOING], peers: [PEER], publications: [OUR_PUBLICATION, THEIR_PUBLICATION] },
  "a2a.peer.list": { peers: [SELF, PEER], grants: [GRANT] },
  "a2a.imported.list": { imported: [IMPORTED], peers: [PEER], publications: [THEIR_PUBLICATION] },
  // The shares (files, public links, chat invites) and their join requests: the page reads them in the same pass.
  "shares.list": { ok: true, shares: [] },
  "shares.requests.list": { ok: true, requests: [] },
};

let answers: Record<string, Answer>;

function methodsCalled(): string[] {
  return h.request.mock.calls.map((call) => call[0] as string);
}

function paramsFor(method: string): Record<string, unknown> | undefined {
  const call = h.request.mock.calls.find((entry) => entry[0] === method);
  return call?.[1] as Record<string, unknown> | undefined;
}

/** An outgoing request whose publication carries the other side's protocol address. */
function listsWithCardUrl() {
  const publication = {
    ...THEIR_PUBLICATION,
    cardUrl: "https://theirs.example/__a2a__/agent/secret-internal-name",
  };
  answers["a2a.pair.list"] = {
    ok: true,
    payload: { requests: [INCOMING, OUTGOING], peers: [PEER], publications: [OUR_PUBLICATION, publication] },
  };
  answers["a2a.publication.list"] = { ok: true, payload: { publications: [OUR_PUBLICATION, publication] } };
  answers["a2a.imported.list"] = { ok: true, payload: { imported: [IMPORTED], peers: [PEER], publications: [publication] } };
}

/** Where each tab lives. Spelled out rather than derived, so a slug that moves fails here. */
const TAB = {
  sharedByYou: "/admin/agent-sharing",
  sharedWithYou: "/admin/agent-sharing/shared-with-you",
  requests: "/admin/agent-sharing/requests",
  pairing: "/admin/agent-sharing/pairing",
} as const;

/** The router's own idea of where the page is, for the cases that move it. */
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderPage(path: string = TAB.sharedByYou) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Connections />
      <LocationProbe />
    </MemoryRouter>,
  );
}

/**
 * The lists are in. Refresh is disabled exactly while the first read is out, so
 * it is the one signal every tab shares -- a row to wait for would tie each case
 * to whichever tab that row lives on.
 */
async function settled() {
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
}

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockReset();
  h.toastError.mockReset();
  h.toastMessage.mockReset();
  h.rosterRefresh.mockClear();
  h.roster = [
    {
      id: "researcher",
      name: "Researcher",
      isDefault: false,
      sessions: { count: 0 },
      executionKind: "embedded",
      identity: { avatarUrl: RESEARCHER_FACE },
    },
    {
      id: "a2a:peer_1:planner",
      name: "Planner",
      isDefault: false,
      sessions: { count: 0 },
      executionKind: "a2a",
      identity: { avatarUrl: PLANNER_FACE },
    },
    { id: "undescribed", name: "Undescribed", isDefault: false, sessions: { count: 0 } },
  ];
  answers = {};
  h.project = null;
  h.request.mockImplementation(async (method: string) => {
    if (answers[method]) return answers[method];
    if (LISTS[method]) return { ok: true, payload: LISTS[method] };
    return { ok: true, payload: {} };
  });
  // jsdom lays nothing out and has no scrollIntoView; the page calls it to land
  // a linked row in view.
  Element.prototype.scrollIntoView = h.scrollIntoView;
  h.scrollIntoView.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Connections page", () => {
  it("is reachable from the Admin menu as Sharing, first under Communications", () => {
    // Operator, 2026-09-23: renamed from Connections (and its address from
    // /admin/connections), moved out of Security, and put first in its group;
    // "Sharing" since the sharing round, at the same address.
    const communications = ADMIN_NAV.find((node) => node.label === "Communications");
    const rows = communications?.children?.map((child) => child.to) ?? [];
    const row = communications?.children?.find((child) => child.to === "/admin/agent-sharing");
    expect(row?.label).toBe("Sharing");
    expect(rows[0]).toBe("/admin/agent-sharing");
    const security = ADMIN_NAV.find((node) => node.key === "admin-security");
    expect(security?.children?.some((child) => child.to === "/admin/agent-sharing")).toBe(false);
  });

  it("shows an incoming request with the facts a person needs to decide", async () => {
    renderPage(TAB.requests);

    const row = await screen.findByText(/Nordvik wants this agent/);
    const card = row.closest("li");
    expect(card).not.toBeNull();
    // WHAT THEY WILL GET, as the card they were shown when they opened the
    // link: the same component the publish preview drew, so the person
    // approving is looking at what the asker looked at.
    expect(card).toHaveTextContent("Researcher");
    expect(card).toHaveTextContent("Reads long documents.");
    // Who (by name, never by key: operator, 2026-09-23), which way it runs,
    // how long the code lasts, and what has already been tried.
    expect(card).not.toHaveTextContent("key_abcdef");
    expect(card).toHaveTextContent("Someone else's instance uses an agent of ours.");
    expect(card).toHaveTextContent(/good for another/);
    // What is left, not what is spent: a person being read a code wants to
    // know whether a mishearing is recoverable.
    expect(card).toHaveTextContent("2 tries left");
  });

  it.each(Object.entries(TAB))("never asks for a code to draw the %s tab", async (_name, path) => {
    renderPage(path);
    await settled();
    expect(methodsCalled()).not.toContain("a2a.pair.code");
  });

  it("takes a long pasted code, untidy as it came, and sends exactly that through a2a.pair.approve", async () => {
    // Pairing wire 4: the code is a thirty-character secret in six groups,
    // pasted out of a message. This is the page's REAL submit path: the box,
    // the Approve button, the RPC. The page has no decoder of its own, so what
    // reaches the runtime is what was pasted, whole: lower case, a doubled
    // space, a line's worth of padding and all. Forgiving those is the job of
    // the ONE decoder (`normalizeA2aPairingSecret`), and the runtime's
    // `incoming.test.ts` pins that it does.
    const pasted = "  k7m2q-9xwld ab3kf  7qmzp-HJ4TN-c8r5v ";
    answers["a2a.pair.approve"] = { ok: true, payload: { grant: GRANT, peer: PEER, publication: OUR_PUBLICATION } };
    renderPage(TAB.requests);
    await screen.findByText(/Nordvik wants this agent/);

    const box = screen.getByLabelText("Code they sent you") as HTMLInputElement;
    // Nothing on the box cuts a long code short or guesses at its shape.
    expect(box.getAttribute("maxlength")).toBeNull();
    expect(box.getAttribute("pattern")).toBeNull();
    // The person is told, before they press anything, that untidy is fine.
    expect(box).toHaveAccessibleDescription(/Spaces, hyphens and capitals do not matter/);

    fireEvent.change(box, { target: { value: pasted } });
    expect(box.value).toBe(pasted);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.approve"));
    expect(paramsFor("a2a.pair.approve")).toEqual({ requestId: "req_in", code: pasted });
    // WHO was let in, and to what, said on success.
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Approved. Nordvik can use Researcher."));
  });

  it("lets an empty box reach the runtime, because an empty code is a wrong one", async () => {
    renderPage(TAB.requests);
    await screen.findByText(/Nordvik wants this agent/);

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.approve"));
    expect(paramsFor("a2a.pair.approve")).toEqual({ requestId: "req_in", code: "" });
  });

  it("shows the runtime's refusal in the runtime's own words", async () => {
    // Deliberately not English: the page must render what it is given rather
    // than recognise a phrase and substitute copy of its own.
    const refusal = "Koden stemmer ikke. Du har to forsøk igjen.";
    answers["a2a.pair.approve"] = { ok: false, error: { code: "INVALID_REQUEST", message: refusal } };
    renderPage(TAB.requests);
    await screen.findByText(/Nordvik wants this agent/);

    fireEvent.change(screen.getByLabelText("Code they sent you"), { target: { value: "NOPE" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(refusal);
  });

  it("words the runtime's refusal token as a sentence", async () => {
    // The handlers answer `invalid_code`, which is not a sentence in anybody's
    // language. The mapping is keyed on the token, never on prose.
    answers["a2a.pair.approve"] = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "invalid_code",
        details: { reason: "invalid_code" },
      },
    };
    renderPage(TAB.requests);
    await screen.findByText(/Nordvik wants this agent/);

    fireEvent.change(screen.getByLabelText("Code they sent you"), { target: { value: "NOPE" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    const alert = await screen.findByRole("alert");
    // The wording moved with the wire: under wire 4 a mismatch is a code that
    // lost a piece, a code for another request, or a request that is not from
    // the person who sent the code, so the sentence says all three.
    expect(alert).toHaveTextContent("That code does not match this request.");
    expect(alert).toHaveTextContent("turn the request down");
    expect(alert).toHaveTextContent("somebody may be in the middle");
    expect(alert).not.toHaveTextContent("invalid_code");
  });

  it("keeps the other installation's own words when it passes one on", async () => {
    answers["a2a.pair.request"] = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "peer_refused: HTTP 409",
        details: { reason: "peer_refused", detail: "HTTP 409" },
      },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.change(screen.getByLabelText("Link they sent you"), {
      target: { value: "https://theirs.example/a2a/pub_2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask for access" }));

    await waitFor(() =>
      expect(h.toastError).toHaveBeenCalledWith("The other installation turned this down. (HTTP 409)"),
    );
  });

  it("fetches the code only when the person asks to see it, and shows it", async () => {
    answers["a2a.pair.code"] = {
      ok: true,
      payload: { requestId: "req_out", code: "QF7T2-9XWLD", expiresAtMs: NOW + 240_000 },
    };
    renderPage(TAB.pairing);
    await settled();
    expect(methodsCalled()).not.toContain("a2a.pair.code");

    fireEvent.click(screen.getByRole("button", { name: "Show the code" }));

    expect(await screen.findByText("QF7T2-9XWLD")).toBeVisible();
    expect(paramsFor("a2a.pair.code")).toEqual({ requestId: "req_out" });
  });

  it("hands the code over whole in a copy box, with the PATH of the other person's Requests tab", async () => {
    const code = "K7M2Q-9XWLD-AB3KF-7QMZP-HJ4TN-C8R5V";
    answers["a2a.pair.code"] = { ok: true, payload: { requestId: "req_out", code, expiresAtMs: NOW + 240_000 } };
    renderPage(TAB.pairing);
    await settled();
    fireEvent.click(screen.getByRole("button", { name: "Show the code" }));

    // Whole, in one element, never cut off with an ellipsis: a code a person
    // can only see part of is a code somebody retypes.
    const shown = await screen.findByText(code);
    expect(shown.tagName).toBe("CODE");
    expect(shown.className).not.toMatch(/truncate/);
    const row = shown.closest("li") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Copy code" })).toBeVisible();
    // Where the OTHER person pastes it: a path, which opens on their address.
    expect(within(row).getByText(TAB.requests).tagName).toBe("CODE");
    expect(within(row).getByRole("button", { name: "Copy path" })).toBeVisible();
    // And never a link: one made here would open THIS installation.
    expect(row.querySelector('a[href*="/admin/agent-sharing"]')).toBeNull();
    // It goes to a person, and the row says that is the whole of their part.
    expect(row).toHaveTextContent(/Whoever enters it is who gets connected/);
    // Nothing is left for this side's person to press: no read-it-out, no
    // "they said it was accepted".
    expect(row).not.toHaveTextContent(/read (this|it) out|on the call/i);
    expect(within(row).queryByRole("button", { name: /code was accepted/i })).toBeNull();
  });

  it("finishes by itself once the other installation has proved a yes", async () => {
    answers["a2a.pair.poll"] = { ok: true, payload: { state: "approved" } };
    answers["a2a.pair.claim"] = {
      ok: true,
      payload: { state: "approved", imported: { ...IMPORTED, localAgentId: "a2a:peer_1:planner" } },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.claim"));
    expect(paramsFor("a2a.pair.claim")).toEqual({ requestId: "req_out" });
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Done. The agent is in your list now."));
  });

  it("files what it imports in the project the person is in", async () => {
    // The operator's report of 2026-09-23: imported from inside their own
    // project, the agent turned up in the default one.
    // Pairing also holds the publish form, which lists the projects.
    h.project = { enabled: true, requireProjectId: () => "proj_acme", projects: [{ id: "proj_acme", name: "Acme" }] };
    answers["a2a.pair.poll"] = { ok: true, payload: { state: "approved" } };
    answers["a2a.pair.claim"] = {
      ok: true,
      payload: { state: "approved", imported: { ...IMPORTED, localAgentId: "a2a:peer_1:planner" } },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.claim"));
    expect(paramsFor("a2a.pair.claim")).toEqual({ requestId: "req_out", projectId: "proj_acme" });
  });

  it("names no project when the person is looking at all of them, so the default project takes it", async () => {
    h.project = { enabled: true, requireProjectId: () => null, projects: [] };
    answers["a2a.pair.poll"] = { ok: true, payload: { state: "approved" } };
    answers["a2a.pair.claim"] = {
      ok: true,
      payload: { state: "approved", imported: { ...IMPORTED, localAgentId: "a2a:peer_1:planner" } },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.claim"));
    expect(paramsFor("a2a.pair.claim")).toEqual({ requestId: "req_out" });
  });

  it("imports nothing while they have not entered it, and claims nothing either", async () => {
    answers["a2a.pair.poll"] = { ok: true, payload: { state: "pending" } };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.poll"));
    await waitFor(() =>
      expect(h.toastMessage).toHaveBeenCalledWith("Not approved yet. They still have to paste the code in."),
    );
    expect(methodsCalled()).not.toContain("a2a.pair.claim");
  });

  it("keeps a forged link's refusal on the row, in words, and claims nothing", async () => {
    answers["a2a.pair.poll"] = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "peer_unproven", details: { reason: "peer_unproven" } },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not prove it holds the code you sent/);
    expect(alert).toHaveTextContent(/Nothing was added/);
    expect(alert).not.toHaveTextContent("peer_unproven");
    expect(alert.closest("li")).not.toBeNull();
    expect(methodsCalled()).not.toContain("a2a.pair.claim");
  });

  it("says why above the list when the runtime ends a request, because the row goes with it", async () => {
    answers["a2a.pair.poll"] = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "peer_unproven_ended", details: { reason: "peer_unproven_ended" } },
    };
    renderPage(TAB.pairing);
    await settled();
    const listsBefore = methodsCalled().filter((method) => method === "a2a.pair.list").length;

    fireEvent.click(screen.getByRole("button", { name: "Check if they approved" }));

    await waitFor(() =>
      expect(
        screen.getAllByRole("alert").some((alert) => alert.closest("li") === null && /has been dropped/.test(alert.textContent ?? "")),
      ).toBe(true),
    );
    // The lists are read again, which is what takes the dead row away.
    await waitFor(() =>
      expect(methodsCalled().filter((method) => method === "a2a.pair.list").length).toBeGreaterThan(listsBefore),
    );
    expect(methodsCalled()).not.toContain("a2a.pair.claim");
  });

  it("asks for access from a pasted link", async () => {
    answers["a2a.pair.request"] = {
      ok: true,
      payload: { request: OUTGOING, cardUrl: "https://theirs.example" },
    };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.change(screen.getByLabelText("Link they sent you"), {
      target: { value: "https://theirs.example/a2a/pub_2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask for access" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.request"));
    expect(paramsFor("a2a.pair.request")).toEqual({ url: "https://theirs.example/a2a/pub_2" });
  });

  it("publishes a local agent and offers the link to send", async () => {
    // Nothing of ours is published in this case, so the picker offers our own
    // agent rather than excluding it as already shared.
    answers["a2a.publication.list"] = { ok: true, payload: { publications: [THEIR_PUBLICATION] } };
    answers["a2a.publish"] = {
      ok: true,
      payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl },
    };
    renderPage(TAB.pairing);
    await settled();

    // The picker offers local agents only: a shared agent runs elsewhere and
    // this instance cannot host it.
    expect(screen.queryByRole("button", { name: /^Planner/ })).toBeNull();
    // And it offers nothing whose kind the roster has not answered: publishing
    // is this instance claiming to host the agent, which it cannot claim about
    // a row it cannot classify.
    expect(screen.queryByRole("button", { name: /^Undescribed/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
    // The profile is sent with the publish, even when it is empty: the empty
    // string clears a field, and reading it as "not supplied" would keep a
    // description an operator had just deleted.
    expect(paramsFor("a2a.publish")).toEqual({ agentId: "researcher", displayName: "", description: "" });
    expect(await screen.findByText("Send this link to the other person")).toBeVisible();
  });

  describe("where a shared agent's new chats go", () => {
    const DEFAULT = "00000000-0000-0000-0000-000000000000";
    const inProjects = (current: string | null = null) => ({
      enabled: true,
      requireProjectId: () => current,
      projects: [
        { id: DEFAULT, name: "Default Project" },
        { id: "proj_acme", name: "Acme" },
      ],
    });
    const ourCard = () =>
      document.querySelector(`[data-a2a-publication="${OUR_PUBLICATION.publicationId}"]`) as HTMLElement;

    it("shows the default project on a card whose publication names none, and moves it on a pick", async () => {
      h.project = inProjects();
      answers["a2a.publish"] = { ok: true, payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl } };
      renderPage(TAB.pairing);
      await settled();

      const select = within(ourCard()).getByLabelText("New chats go to:") as HTMLSelectElement;
      expect(select.value).toBe(DEFAULT);
      expect(within(select).getByRole("option", { name: "Default Project" })).toBeTruthy();

      fireEvent.change(select, { target: { value: "proj_acme" } });
      await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
      // The existing update, and nothing else on the row: not the profile, not a new link.
      expect(paramsFor("a2a.publish")).toEqual({ agentId: "researcher", projectId: "proj_acme" });
      await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("New chats with Researcher go to Acme."));
    });

    it("sends null to put them back in the default project", async () => {
      h.project = inProjects();
      const filed = { ...OUR_PUBLICATION, projectId: "proj_acme" };
      answers["a2a.publication.list"] = { ok: true, payload: { publications: [filed, THEIR_PUBLICATION] } };
      answers["a2a.publish"] = { ok: true, payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl } };
      renderPage(TAB.pairing);
      await settled();

      const select = within(ourCard()).getByLabelText("New chats go to:") as HTMLSelectElement;
      expect(select.value).toBe("proj_acme");
      fireEvent.change(select, { target: { value: DEFAULT } });
      await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
      expect(paramsFor("a2a.publish")).toEqual({ agentId: "researcher", projectId: null });
    });

    it("shows a project that no longer exists as the default, which is where the chats now go", async () => {
      h.project = inProjects();
      const filed = { ...OUR_PUBLICATION, projectId: "proj_deleted" };
      answers["a2a.publication.list"] = { ok: true, payload: { publications: [filed, THEIR_PUBLICATION] } };
      renderPage(TAB.pairing);
      await settled();

      expect((within(ourCard()).getByLabelText("New chats go to:") as HTMLSelectElement).value).toBe(DEFAULT);
    });

    it("publishes into the project the person is in unless they pick another", async () => {
      h.project = inProjects("proj_acme");
      answers["a2a.publication.list"] = { ok: true, payload: { publications: [THEIR_PUBLICATION] } };
      answers["a2a.publish"] = { ok: true, payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl } };
      renderPage(TAB.pairing);
      await settled();

      fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
      expect((screen.getByLabelText("New chats go to:") as HTMLSelectElement).value).toBe("proj_acme");
      fireEvent.click(screen.getByRole("button", { name: "Publish" }));

      await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
      expect(paramsFor("a2a.publish")).toEqual({
        agentId: "researcher",
        displayName: "",
        description: "",
        projectId: "proj_acme",
      });
    });

    it("sends no project for the default one, from the form", async () => {
      h.project = inProjects("proj_acme");
      answers["a2a.publication.list"] = { ok: true, payload: { publications: [THEIR_PUBLICATION] } };
      answers["a2a.publish"] = { ok: true, payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl } };
      renderPage(TAB.pairing);
      await settled();

      fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
      fireEvent.change(screen.getByLabelText("New chats go to:"), { target: { value: DEFAULT } });
      fireEvent.click(screen.getByRole("button", { name: "Publish" }));

      await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
      expect(paramsFor("a2a.publish")).toEqual({ agentId: "researcher", displayName: "", description: "" });
    });

    it("offers no choice where projects are off", async () => {
      renderPage(TAB.pairing);
      await settled();
      expect(screen.queryByLabelText("New chats go to:")).toBeNull();
    });
  });

  it("says what a holder of the link will see, and shows it, before the link exists", async () => {
    // The operator's ruling in one step: the sentence, then the card as the
    // other person will see it, both before anything is published.
    answers["a2a.publication.list"] = { ok: true, payload: { publications: [THEIR_PUBLICATION] } };
    renderPage(TAB.pairing);
    await settled();

    // Nothing to preview until an agent is chosen.
    expect(screen.queryByText(/Anyone with the link sees this card/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
    // Labelled in words on the page, not by a placeholder that goes when you type.
    fireEvent.change(screen.getByLabelText(/^Name they see/), { target: { value: "Rae" } });
    fireEvent.change(screen.getByLabelText(/^Description they see/), {
      target: { value: "Reads long documents." },
    });

    const sentence = screen.getByText(/Anyone with the link sees this card/);
    expect(sentence).toBeVisible();
    expect(screen.getByText(/cannot use the agent/)).toBeVisible();
    // Scoped to the publish block: the approval row below renders a card too,
    // and an unscoped query finds that one and passes for the wrong reason.
    const preview = sentence.parentElement?.querySelector("[data-a2a-share-card]");
    expect(preview).not.toBeNull();
    expect(preview).toHaveTextContent("Rae");
    expect(preview).toHaveTextContent("Reads long documents.");
    // The agent's own face, whatever the card is going to call it.
    expect(preview?.querySelector("img")).toHaveAttribute("src", RESEARCHER_FACE);
    // It has a picture, so the promise of "the picture" needs no caveat.
    expect(document.querySelector("[data-a2a-publish-no-picture]")).toBeNull();
    // Nothing has been published by looking at the preview.
    expect(methodsCalled()).not.toContain("a2a.publish");
  });

  it("says so when the agent has no picture to send, and still draws the face it wears here", async () => {
    // Only a picture FILE travels. An agent with none wears a generated face on
    // this installation, and the other side generates its own, so "the picture
    // above" would be a promise nobody keeps.
    h.roster = h.roster.map((agent) => (agent.id === "researcher" ? { ...agent, identity: undefined } : agent));
    answers["a2a.publication.list"] = { ok: true, payload: { publications: [THEIR_PUBLICATION] } };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
    fireEvent.change(screen.getByLabelText(/^Name they see/), { target: { value: "Rae" } });

    const sentence = screen.getByText(/Anyone with the link sees this card/);
    const preview = sentence.parentElement?.querySelector("[data-a2a-share-card]");
    // Seeded on the AGENT, so it is the face the picker beside it draws, and
    // not one made from the name typed into the box.
    expect(preview?.querySelector("img")?.getAttribute("src")).toBe(getAgentAvatarUrl({ id: "researcher" }));
    expect(document.querySelector("[data-a2a-publish-no-picture]")).toHaveTextContent(/no picture of its own/);
  });

  it("draws each agent with the face the rest of the product gives it", async () => {
    // The operator's report of 2026-09-21. One of OURS wore a face generated
    // from the share's name on the page that shares it, because no picture is
    // ever sent for a local publication and the card had nobody else to ask.
    renderPage(TAB.pairing);
    await settled();
    const ours = document.querySelector(`[data-a2a-publication="${OUR_PUBLICATION.publicationId}"]`);
    expect(ours?.querySelector("img")).toHaveAttribute("src", RESEARCHER_FACE);

    // The request somebody sent for it is about the same agent.
    cleanup();
    renderPage(TAB.requests);
    const request = (await screen.findByText(/Nordvik wants this agent/)).closest("li");
    expect(request?.querySelector("[data-a2a-share-card] img")).toHaveAttribute("src", RESEARCHER_FACE);

    // An import wears the roster's copy of its imported picture, stamp and all,
    // although the publication row in this fixture carries no path of its own.
    cleanup();
    renderPage(TAB.pairing);
    await settled();
    const imported = document.querySelector(`[data-a2a-imported="${IMPORTED.localAgentId}"]`);
    expect(imported?.querySelector("[data-a2a-share-card] img")).toHaveAttribute("src", PLANNER_FACE);

    // A request still waiting has no agent here yet, so it has nobody to ask
    // and keeps the face made from the name. A control for the three above.
    const waiting = document.querySelector(`[data-a2a-request="${OUTGOING.requestId}"] img`);
    expect(waiting?.getAttribute("src")).not.toBe(PLANNER_FACE);
    // A generated face, served by this instance.
    expect(waiting?.getAttribute("src")).toMatch(/^\/__avatars__\/generated\/a2a-share/);
  });

  it("shows the card behind a pasted link before it asks anybody for anything", async () => {
    answers["a2a.share.preview"] = {
      ok: true,
      payload: {
        card: { displayName: "Planner", description: "Plans things.", fetched: true },
        url: "https://theirs.example/__a2a__/share/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
    };
    answers["a2a.pair.request"] = {
      ok: true,
      payload: { request: { ...OUTGOING, requestId: "req_new" }, cardUrl: "https://theirs.example" },
    };
    answers["a2a.pair.code"] = { ok: true, payload: { requestId: "req_new", code: "ABC12-34DEF", expiresAtMs: NOW + 600_000 } };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.change(screen.getByLabelText("Link they sent you"), {
      target: { value: "  https://theirs.example/__a2a__/share/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Look at the link" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.share.preview"));
    expect(await screen.findByText("Plans things.")).toBeVisible();
    // Looking is not asking.
    expect(methodsCalled()).not.toContain("a2a.pair.request");

    fireEvent.click(screen.getByRole("button", { name: "Ask for access" }));
    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.request"));
    expect(screen.queryByText(/answered without a request/)).toBeNull();
    // The link the RUNTIME parsed, not the whitespace that was pasted, so the
    // request goes where the card came from.
    expect(paramsFor("a2a.pair.request")).toMatchObject({
      url: "https://theirs.example/__a2a__/share/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
  });

  it("stops sharing a publication, and says how many connections that ended", async () => {
    answers["a2a.unpublish"] = { ok: true, payload: { publicationId: "pub_1", revokedGrants: 2 } };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
    // Asked in Player One's own dialog, which says what it costs, and nothing has
    // happened until the person answers it.
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Stop sharing Researcher?");
    expect(dialog).toHaveTextContent(/loses access straight away/);
    expect(methodsCalled()).not.toContain("a2a.unpublish");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop sharing" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.unpublish"));
    expect(paramsFor("a2a.unpublish")).toEqual({ publicationId: "pub_1" });
    await waitFor(() =>
      expect(h.toastSuccess).toHaveBeenCalledWith(
        "Stopped sharing Researcher. 2 connections ended. Choose it above to share it again.",
      ),
    );
  });

  it("shows an agent whose sharing was stopped as not shared: no link, and back in the picker to share again", async () => {
    // The runtime keeps the row for the approvals and chats that point at it,
    // with no link (`shared: false`). It used to rotate the link instead, and
    // the page listed the agent as shared with a fresh link that still worked.
    answers["a2a.publication.list"] = {
      ok: true,
      payload: {
        publications: [{ ...OUR_PUBLICATION, shared: false, shareUrl: undefined }, THEIR_PUBLICATION],
      },
    };
    answers["a2a.publish"] = {
      ok: true,
      payload: { publication: OUR_PUBLICATION, shareUrl: OUR_PUBLICATION.shareUrl },
    };
    renderPage(TAB.pairing);
    await settled();

    // Nothing offers its link or its sharing controls any more.
    expect(screen.queryByRole("button", { name: "Stop sharing" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New link" })).toBeNull();
    expect(screen.queryByText(OUR_PUBLICATION.shareUrl)).toBeNull();
    // It is back in the picker, and choosing it shares it again.
    fireEvent.click(screen.getByRole("button", { name: /^Researcher/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(methodsCalled()).toContain("a2a.publish"));
    expect(paramsFor("a2a.publish")).toMatchObject({ agentId: "researcher" });
  });

  it("ends one grant through a2a.grant.revoke", async () => {
    answers["a2a.grant.revoke"] = { ok: true, payload: { grant: { ...GRANT, state: "revoked" } } };
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "End access" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("End Nordvik's access to Researcher?");
    fireEvent.click(within(dialog).getByRole("button", { name: "End access" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.grant.revoke"));
    expect(paramsFor("a2a.grant.revoke")).toEqual({ grantId: "grant_1" });
  });

  /**
   * NAMING A CONNECTION AFTER THE PAIRING. The name is this installation's
   * own and lives on the peer, so it goes through `a2a.peer.rename` with the
   * peer's id, and the page reads the lists again to show it. Clearing sends
   * null, which the runtime reads as "name it by its address again".
   */
  it("renames a connection in place through a2a.peer.rename, and reads the lists again", async () => {
    answers["a2a.peer.rename"] = { ok: true, payload: { peer: { ...PEER, label: "Nordvik office" } } };
    renderPage(TAB.pairing);
    await settled();
    const row = document.querySelector<HTMLElement>('[data-a2a-grant="grant_1"]');
    expect(row).not.toBeNull();
    const reads = methodsCalled().filter((method) => method === "a2a.peer.list").length;

    fireEvent.click(within(row!).getByRole("button", { name: "Rename" }));
    const box = within(row!).getByLabelText("Your name for them");
    expect(box).toHaveValue("Nordvik");
    expect(box).toHaveAttribute("maxLength", "64");
    fireEvent.change(box, { target: { value: "  Nordvik office  " } });
    fireEvent.click(within(row!).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.peer.rename"));
    expect(paramsFor("a2a.peer.rename")).toEqual({ peerId: "peer_1", label: "Nordvik office" });
    await waitFor(() =>
      expect(methodsCalled().filter((method) => method === "a2a.peer.list").length).toBeGreaterThan(reads),
    );
    await waitFor(() => expect(within(row!).queryByLabelText("Your name for them")).toBeNull());
  });

  it("clears a connection's name with null", async () => {
    answers["a2a.peer.rename"] = { ok: true, payload: { peer: { ...PEER, label: undefined } } };
    renderPage(TAB.pairing);
    await settled();
    const row = document.querySelector<HTMLElement>('[data-a2a-grant="grant_1"]')!;

    fireEvent.click(within(row).getByRole("button", { name: "Rename" }));
    fireEvent.click(within(row).getByRole("button", { name: "Clear name" }));
    await waitFor(() => expect(methodsCalled()).toContain("a2a.peer.rename"));
    expect(paramsFor("a2a.peer.rename")).toEqual({ peerId: "peer_1", label: null });
  });

  it("says the runtime's refusal when a name cannot be used, and keeps the box open", async () => {
    answers["a2a.peer.rename"] = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "invalid_label", details: { reason: "invalid_label" } },
    };
    renderPage(TAB.pairing);
    await settled();
    const row = document.querySelector<HTMLElement>('[data-a2a-grant="grant_1"]')!;

    fireEvent.click(within(row).getByRole("button", { name: "Rename" }));
    fireEvent.change(within(row).getByLabelText("Your name for them"), { target: { value: "x" } });
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalled());
    expect(String(h.toastError.mock.calls[0]?.[0])).not.toBe("invalid_label");
    expect(within(row).getByLabelText("Your name for them")).toBeInTheDocument();
  });

  it("ends nothing when the person cancels", async () => {
    renderPage(TAB.pairing);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "End access" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(methodsCalled()).not.toContain("a2a.grant.revoke");
  });

  it("turns a request down only after the person confirms, then puts focus back on the block", async () => {
    answers["a2a.pair.reject"] = { ok: true, payload: { requestId: INCOMING.requestId } };
    renderPage(TAB.requests);
    await screen.findByText(/Nordvik wants this agent/);

    fireEvent.click(screen.getByRole("button", { name: "Turn down" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Turn down the request from Nordvik?");
    expect(methodsCalled()).not.toContain("a2a.pair.reject");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn down" }));

    await waitFor(() => expect(methodsCalled()).toContain("a2a.pair.reject"));
    expect(paramsFor("a2a.pair.reject")).toEqual({ requestId: INCOMING.requestId });
    // The answered row goes and takes its buttons with it. Focus lands on the
    // block's heading rather than being dropped at the top of the document.
    await waitFor(() => expect(screen.getByRole("heading", { name: "Waiting for you" })).toHaveFocus());
  });

  it("shows where a request went as the installation only, never the path behind it", async () => {
    // The share link names no agent on purpose, so the row must not either. It
    // says where the link led and which key answered there, from the REQUEST'S
    // own row: a request we made names no publication and no peer, because
    // nothing the other side said about itself is written until it is proved.
    listsWithCardUrl();
    renderPage(TAB.pairing);
    await settled();

    const where = document.querySelector(`[data-a2a-request-origin="${OUTGOING.requestId}"]`);
    expect(where?.textContent).toBe("https://theirs.example");
    const row = document.querySelector(`[data-a2a-request="${OUTGOING.requestId}"]`) as HTMLElement;
    expect(row).toHaveTextContent("on theirs.example");
    // The key that answered is not a name and is not printed.
    expect(row).not.toHaveTextContent("f00dfeed");
    expect(document.body).not.toHaveTextContent("secret-internal-name");
    expect(document.body.innerHTML).not.toContain("secret-internal-name");
  });

  it("offers the way to a shared agent's own page, and the roster's refresh, on its row", async () => {
    renderPage(TAB.pairing);
    await settled();

    const row = document.querySelector(`[data-a2a-imported="${IMPORTED.localAgentId}"]`) as HTMLElement;
    expect(within(row).getByRole("link", { name: "View agent" })).toHaveAttribute(
      "href",
      `/agents/${encodeURIComponent(IMPORTED.localAgentId)}`,
    );
    // The roster's own control, so the sentences about a card that could not be
    // fetched have one owner.
    const refresh = row.querySelector(`[data-a2a-profile-refresh="${IMPORTED.localAgentId}"]`) as HTMLElement;
    expect(refresh).not.toBeNull();

    // And the page reads its rows again as soon as the refresh lands, so the
    // new card is not a fifteen-second wait away.
    answers["a2a.imported.refresh"] = {
      ok: true,
      payload: { localAgentId: IMPORTED.localAgentId, card: { displayName: "Planner", fetched: true } },
    };
    const readsBefore = methodsCalled().filter((method) => method === "a2a.imported.list").length;
    fireEvent.click(refresh);
    await waitFor(() =>
      expect(methodsCalled().filter((method) => method === "a2a.imported.list").length).toBeGreaterThan(readsBefore),
    );
    // And the roster, which is where the row's face comes from.
    expect(h.rosterRefresh).toHaveBeenCalledTimes(1);
    expect(paramsFor("a2a.imported.refresh")).toEqual({ localAgentId: IMPORTED.localAgentId });
  });

  it("draws no empty state before the lists have answered", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.request.mockImplementation(async (method: string) => {
      await held;
      return { ok: true, payload: LISTS[method] ?? {} };
    });
    renderPage(TAB.requests);

    expect(await screen.findByText("Loading connections…")).toBeVisible();
    // "Nothing is waiting for you" here would be an answer to a question that
    // has not been asked yet, and there IS a request waiting.
    expect(screen.queryByText("Nothing is waiting for you")).toBeNull();

    release();
    expect(await screen.findByText(/Nordvik wants this agent/)).toBeVisible();
    expect(screen.queryByText("Loading connections…")).toBeNull();
  });

  it("shows only the runtime's words when the first read fails", async () => {
    const refusal = "Tilkoblingen ble brutt.";
    h.request.mockImplementation(async () => ({ ok: false, error: { code: "UNAVAILABLE", message: refusal } }));
    renderPage(TAB.pairing);

    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(screen.queryByText("You are not sharing any agents")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("says what to do next where a list is empty", async () => {
    for (const method of Object.keys(LISTS)) {
      answers[method] = { ok: true, payload: method.startsWith("shares.") ? { ok: true } : {} };
    }
    renderPage(TAB.pairing);
    await settled();
    expect(screen.getByText("You are not sharing any agents")).toBeVisible();
    expect(screen.getByText(/Choose an agent above and publish it/)).toBeVisible();

    cleanup();
    renderPage(TAB.requests);
    await settled();
    expect(screen.getByText("Nothing is waiting for you")).toBeVisible();
    expect(screen.getByText(/their request appears here/)).toBeVisible();
  });

  it("says plainly why a shared agent cannot be reached from this installation", async () => {
    renderPage(TAB.pairing);
    const imported = await screen.findByText("Agents shared with you");
    const section = imported.closest("section");
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByText(/cannot reach shared agents right now/))
      .toBeVisible();
    // The row is a share card now, and it carries the roster's OWN badge rather
    // than a second wording of one fact -- which is also what gives the browser
    // journey `data-remote-agent-badge` to select on.
    expect(within(section as HTMLElement).getAllByText("Shared with you").length).toBeGreaterThan(0);
    // The POSITIVE CONTROL for the live journey, which asserts the absence of
    // this element to mean "the shared agent is usable". An absence assertion
    // whose selector matches nothing anywhere passes for the wrong reason and
    // says nothing -- that is precisely how the old wording check survived the
    // flip as a test that could not fail. This proves the selector can match.
    const sentence = (section as HTMLElement).querySelector("[data-a2a-imported-unavailable]");
    expect(sentence).not.toBeNull();
    expect(sentence?.getAttribute("data-a2a-imported-unavailable")).toBe(IMPORTED.localAgentId);
  });
});

describe("Connections page tabs", () => {
  it("opens on Shared by you at the bare path, with the other tabs one press away", async () => {
    renderPage(TAB.sharedByYou);
    await settled();

    expect(screen.getByRole("region", { name: "Shared by you" })).toBeInTheDocument();
    // What is on another tab is not on this one: a tab that still drew the
    // whole page underneath would pass every other case in this file.
    expect(screen.queryByText(/Nordvik wants this agent/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "Agents you share" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Agents shared with you" })).toBeNull();

    // In a landmark with a name, so a screen reader can reach the strip and
    // knows what it is a strip of.
    const strip = screen.getByRole("navigation", { name: "Sharing sections" });
    for (const name of ["Shared by you", "Shared with you", /^Requests/, "Pairing"]) {
      expect(within(strip).getByRole("button", { name })).toBeVisible();
    }
    expect(screen.getByRole("button", { name: "Shared by you" })).toHaveAttribute("aria-current", "page");
  });

  it.each([
    ["shared-with-you", TAB.sharedWithYou, "Shares you joined", "Shared with you"],
    ["requests", TAB.requests, "Waiting for you", /^Requests/],
    ["pairing", TAB.pairing, "Agents you share", "Pairing"],
  ] as const)("a link straight to %s lands on that tab", async (_slug, path, heading, tabName) => {
    // The same render a reload performs: nothing but the address says which tab.
    renderPage(path);
    await settled();

    expect(screen.getByRole("heading", { name: heading, level: 2 })).toBeVisible();
    expect(screen.getByRole("button", { name: tabName })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("region", { name: "Shared by you" })).toBeNull();
  });

  it("lands the retired public-links address on the default tab", async () => {
    renderPage("/admin/agent-sharing/public-links");
    await settled();
    expect(screen.getByRole("button", { name: "Shared by you" })).toHaveAttribute("aria-current", "page");
  });

  it("moves to a tab by its address, so Back and a reload both work", async () => {
    renderPage(TAB.sharedByYou);
    await settled();

    fireEvent.click(screen.getByRole("button", { name: "Pairing" }));

    expect(await screen.findByRole("heading", { name: "Agents you share" })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(TAB.pairing);
  });

  it("says on the strip that somebody is waiting, from whichever tab is open", async () => {
    renderPage(TAB.pairing);
    await settled();

    // One incoming request in the fixture. The outgoing one is this side's own
    // and is not a call on anybody here.
    const requests = screen.getByRole("button", { name: /^Requests/ });
    expect(requests).toHaveAccessibleName("Requests waiting: 1");

    fireEvent.click(requests);
    expect(await screen.findByText(/Nordvik wants this agent/)).toBeVisible();
  });

  it("counts a join request on a share with the pairing requests", async () => {
    answers["shares.requests.list"] = {
      ok: true,
      payload: {
        ok: true,
        requests: [
          { requestId: "sreq_1", shareId: "share_1", shareName: "Contract", displayName: "Jake", state: "pending" },
          { requestId: "sreq_2", shareId: "share_1", shareName: "Contract", displayName: "Old", state: "refused" },
        ],
      },
    };
    renderPage(TAB.pairing);
    await settled();
    expect(screen.getByRole("button", { name: /^Requests/ })).toHaveAccessibleName("Requests waiting: 2");
  });

  it("shows no count when nobody is waiting", async () => {
    answers["a2a.pair.list"] = {
      ok: true,
      payload: { requests: [OUTGOING], peers: [PEER], publications: [THEIR_PUBLICATION] },
    };
    renderPage(TAB.sharedByYou);
    await settled();

    expect(screen.getByRole("button", { name: /^Requests/ })).toHaveAccessibleName("Requests");
  });

  it("says somebody is waiting on every other tab, one press from the request", async () => {
    // The strip folds tabs that do not fit into a popover, and this page is
    // narrow in the ordinary case, so the count alone can be out of sight.
    renderPage(TAB.sharedWithYou);
    await settled();

    const notice = document.querySelector("[data-connections-waiting]");
    expect(notice).toHaveTextContent("1 request is waiting for you.");
    expect(notice?.closest("[role=status]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Review requests" }));
    expect(await screen.findByText(/Nordvik wants this agent/)).toBeVisible();
    expect(screen.getByTestId("location").textContent).toBe(TAB.requests);
    // On the tab that shows them it would only repeat the rows under it.
    expect(document.querySelector("[data-connections-waiting]")).toBeNull();
  });

  it("says nothing of the kind when nobody is waiting", async () => {
    answers["a2a.pair.list"] = {
      ok: true,
      payload: { requests: [OUTGOING], peers: [PEER], publications: [THEIR_PUBLICATION] },
    };
    renderPage(TAB.sharedByYou);
    await settled();
    expect(document.querySelector("[data-connections-waiting]")).toBeNull();
  });

  it("never marks an agent this installation shares as shared with it", async () => {
    renderPage(TAB.pairing);
    await settled();
    const ours = document.querySelector(`[data-a2a-publication="${OUR_PUBLICATION.publicationId}"]`);
    expect(ours).toHaveTextContent("Researcher");
    expect(ours?.querySelector("[data-remote-agent-badge]")).toBeNull();

    cleanup();
    renderPage(TAB.requests);
    const request = (await screen.findByText(/Nordvik wants this agent/)).closest("li");
    expect(request?.querySelector("[data-a2a-share-card]")).not.toBeNull();
    expect(request?.querySelector("[data-remote-agent-badge]")).toBeNull();

    // The positive control: the same card on an agent that WAS shared with us.
    cleanup();
    renderPage(TAB.pairing);
    await settled();
    expect(document.querySelector("[data-a2a-imported] [data-remote-agent-badge]")).not.toBeNull();
  });

  it("takes a chat card's request link to the tab that holds the request", async () => {
    // The card links to the bare page with the id and no tab, because it cannot
    // know how the page is laid out.
    renderPage(`/admin/agent-sharing?request=${INCOMING.requestId}`);

    expect(await screen.findByText(/Nordvik wants this agent/)).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(`${TAB.requests}?request=${INCOMING.requestId}`);
    // And on the row, not merely on its tab.
    await waitFor(() => expect(h.scrollIntoView).toHaveBeenCalled());
    expect(h.scrollIntoView.mock.contexts[0]).toBe(document.querySelector(`[data-a2a-request="${INCOMING.requestId}"]`));
  });

  it("takes a pairing this side started to Pairing, where its code is", async () => {
    renderPage(`/admin/agent-sharing?request=${OUTGOING.requestId}`);

    expect(await screen.findByRole("button", { name: "Show the code" })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(`${TAB.pairing}?request=${OUTGOING.requestId}`);
  });

  it("takes a grant link to Pairing, where both directions of approval are", async () => {
    renderPage(`${TAB.requests}?grant=${GRANT.grantId}`);

    expect(await screen.findByRole("button", { name: "End access" })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(`${TAB.pairing}?grant=${GRANT.grantId}`);
  });

  it("stays put for an id that matches nothing, and lets the person leave a highlighted tab", async () => {
    renderPage(`${TAB.sharedWithYou}?request=req_gone`);
    await settled();
    expect(screen.getByTestId("location")).toHaveTextContent(`${TAB.sharedWithYou}?request=req_gone`);

    cleanup();
    renderPage(`${TAB.requests}?request=${INCOMING.requestId}`);
    await screen.findByText(/Nordvik wants this agent/);
    fireEvent.click(screen.getByRole("button", { name: "Pairing" }));

    // The highlight is dropped with the move. Carried along, it would send the
    // person straight back to Requests and the strip would be unusable.
    expect(await screen.findByRole("heading", { name: "Agents you share", level: 2 })).toBeVisible();
    expect(screen.getByTestId("location").textContent).toBe(TAB.pairing);
  });

  it("puts both directions' approvals on Pairing, each in its own block", async () => {
    const IMPORT_GRANT = {
      ...GRANT,
      grantId: "grant_2",
      direction: "import" as const,
      granteePeerId: SELF.peerId,
      publicationId: "pub_2",
    };
    answers["a2a.peer.list"] = { ok: true, payload: { peers: [SELF, PEER], grants: [GRANT, IMPORT_GRANT] } };

    renderPage(TAB.pairing);
    await settled();
    const ours = document.querySelector(`[data-a2a-grant="${GRANT.grantId}"]`)?.closest("section");
    const theirs = document.querySelector(`[data-a2a-grant="${IMPORT_GRANT.grantId}"]`)?.closest("section");
    expect(ours).not.toBeNull();
    expect(theirs).not.toBeNull();
    expect(ours).not.toBe(theirs);

    cleanup();
    renderPage(TAB.sharedWithYou);
    await settled();
    expect(document.querySelectorAll("[data-a2a-grant]")).toHaveLength(0);
  });
});

/**
 * What another installation is called.
 *
 * The rows said "Instance 1a2b3c4d", and under "Access you have been given" that
 * was THIS installation's own key: the grantee of an import is us, and the row
 * named its grantee. The fixtures here used to give an import the other side as
 * its grantee, which the runtime never writes, so nothing saw it.
 */
describe("what another installation is called", () => {
  const UNNAMED = { ...PEER, label: undefined };
  const THEIRS_WITH_ADDRESS = {
    ...THEIR_PUBLICATION,
    cardUrl: "https://theirs.example/__a2a__/agent/secret-internal-name",
  };
  const IMPORT_GRANT = {
    ...GRANT,
    grantId: "grant_2",
    direction: "import" as const,
    granteePeerId: SELF.peerId,
    publicationId: "pub_2",
  };

  function listsWith(peer: typeof UNNAMED | typeof PEER, incoming: Record<string, unknown> = INCOMING) {
    answers["a2a.publication.list"] = { ok: true, payload: { publications: [OUR_PUBLICATION, THEIRS_WITH_ADDRESS] } };
    answers["a2a.pair.list"] = {
      ok: true,
      payload: { requests: [incoming, OUTGOING], peers: [peer], publications: [OUR_PUBLICATION, THEIRS_WITH_ADDRESS] },
    };
    answers["a2a.peer.list"] = { ok: true, payload: { peers: [SELF, peer], grants: [GRANT, IMPORT_GRANT] } };
    answers["a2a.imported.list"] = {
      ok: true,
      payload: { imported: [IMPORTED], peers: [peer], publications: [THEIRS_WITH_ADDRESS] },
    };
  }

  // THE ONE THAT BITES.
  it("names the agent's host under access we were given, never this installation itself", async () => {
    listsWith(UNNAMED);
    renderPage(TAB.pairing);
    await settled();

    const grant = document.querySelector(`[data-a2a-grant="${IMPORT_GRANT.grantId}"]`);
    expect(grant).toHaveTextContent("theirs.example");
    expect(grant).not.toHaveTextContent("key_abcdef");
    expect(document.body).not.toHaveTextContent("key_self");
    // The asking row and the shared agent's row say the same name.
    expect(document.querySelector(`[data-a2a-request="${OUTGOING.requestId}"]`)).toHaveTextContent("on theirs.example");
    expect(document.querySelector(`[data-a2a-imported="${IMPORTED.localAgentId}"]`)).toHaveTextContent("theirs.example");
    // Only the host: the path names the owner's private id for their agent.
    expect(document.body.innerHTML).not.toContain("secret-internal-name");
  });

  it("prefers the name somebody gave it", async () => {
    listsWith(PEER);
    renderPage(TAB.pairing);
    await settled();
    expect(document.querySelector(`[data-a2a-grant="${IMPORT_GRANT.grantId}"]`)).toHaveTextContent("Nordvik");
  });

  it("calls an installation that is asking by the host in its request", async () => {
    // A different installation from the one that shares with us, so the only
    // address known for it is the one in its own request.
    const asking = { ...UNNAMED, peerId: "peer_3", keyId: "key_1a2b3c4d5e6f7080" };
    listsWith(UNNAMED, { ...INCOMING, granteePeerId: asking.peerId, returnOrigin: "https://asking.example/ignored" });
    answers["a2a.peer.list"] = { ok: true, payload: { peers: [SELF, UNNAMED, asking], grants: [] } };
    renderPage(TAB.requests);
    await settled();
    expect(await screen.findByText("asking.example wants this agent")).toBeVisible();
  });

  it("is plain words, never the start of its key, when no name and no address are known", async () => {
    // An installation we approved that shares nothing with us: its request is
    // answered and gone, and the approval row carries no address.
    listsWith(UNNAMED);
    const approved = { ...UNNAMED, peerId: "peer_2", keyId: "key_9f8e7d6c5b4a3210" };
    const theirGrant = { ...GRANT, grantId: "grant_3", granteePeerId: approved.peerId };
    answers["a2a.peer.list"] = { ok: true, payload: { peers: [SELF, UNNAMED, approved], grants: [theirGrant] } };
    renderPage(TAB.pairing);
    await settled();
    const row = document.querySelector(`[data-a2a-grant="${theirGrant.grantId}"]`);
    expect(row?.querySelector("[data-a2a-grant-holder]")).toHaveTextContent("Another installation");
    expect(row).not.toHaveTextContent("key_9f8e");
  });
});

/**
 * "Who has access" and its mirror, named and drawn (operator report,
 * 2026-09-23): the cards read "Testy / host.example · c083aaac30994b22…",
 * "Testy / Installation @open" and "eira / …", with no faces. Each row now
 * says which agent, as the roster names and draws it, and who has it: an
 * installation (an icon, it is neither agent nor person) or a public link.
 */
describe("who has access, named and drawn", () => {
  const EIRA_FACE = "/__avatars__/eira?v=k3";
  // A share nobody named: its card says the neutral name, and the row used to
  // fall back to the agent's id.
  const EIRA_PUBLICATION = {
    publicationId: "pub_eira",
    hostPeerId: "peer_self",
    hostAgentId: "eira",
    isLocal: true,
    createdAtMs: NOW - 3_600_000,
  };
  const ASKER = { ...PEER, peerId: "peer_4", keyId: "c083aaac30994b22c083aaac30994b22", label: undefined };
  const EIRA_GRANT = {
    ...GRANT,
    grantId: "grant_eira",
    granteePeerId: ASKER.peerId,
    publicationId: EIRA_PUBLICATION.publicationId,
    returnOrigin: "https://asker.example",
  };
  const OPEN_GRANT = {
    ...GRANT,
    grantId: "grant_open",
    granteePeerId: "@open",
    granteeKind: "open" as const,
    state: "revoked" as const,
    revokedAtMs: NOW - 1_000,
  };

  beforeEach(() => {
    h.roster.push({
      id: "eira",
      name: "eira",
      isDefault: false,
      sessions: { count: 0 },
      executionKind: "embedded",
      identity: { name: "Eira Lund", avatarUrl: EIRA_FACE },
    });
    answers["a2a.publication.list"] = {
      ok: true,
      payload: { publications: [OUR_PUBLICATION, THEIR_PUBLICATION, EIRA_PUBLICATION] },
    };
    answers["a2a.peer.list"] = {
      ok: true,
      payload: { peers: [SELF, PEER, ASKER], grants: [GRANT, EIRA_GRANT, OPEN_GRANT] },
    };
  });

  function grantRow(grantId: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(`[data-a2a-grant="${grantId}"]`);
    if (!row) throw new Error(`no row for ${grantId}`);
    return row;
  }

  it("names our agent as the roster does, over the agent's id, with its face", async () => {
    renderPage(TAB.pairing);
    await settled();
    const row = grantRow(EIRA_GRANT.grantId);
    expect(row.querySelector("[data-a2a-grant-agent]")).toHaveTextContent("Eira Lund");
    expect(row.querySelector('img[data-a2a-grant-face="agent"]')).toHaveAttribute("src", EIRA_FACE);
    // Who has it: the host it asked to be called back at, drawn as an installation.
    expect(row.querySelector("[data-a2a-grant-holder]")).toHaveTextContent("asker.example");
    expect(row.querySelector('[data-a2a-grant-face="installation"]')).not.toBeNull();
    // Never the key, whole or in part.
    expect(row).not.toHaveTextContent("c083aaac");
    expect(row).not.toHaveTextContent(/\u2026/);
  });

  it("calls a public link's approval a public link, never its reserved grantee", async () => {
    renderPage(TAB.pairing);
    await settled();
    const row = grantRow(OPEN_GRANT.grantId);
    expect(row.querySelector("[data-a2a-grant-agent]")).toHaveTextContent("Researcher");
    expect(row.querySelector('img[data-a2a-grant-face="agent"]')).toHaveAttribute("src", RESEARCHER_FACE);
    expect(row.querySelector("[data-a2a-grant-holder]")).toHaveTextContent("Public link");
    expect(row.querySelector('[data-a2a-grant-face="public-link"]')).not.toBeNull();
    expect(row).toHaveTextContent("Ended");
    expect(row).not.toHaveTextContent("@open");
    expect(row).not.toHaveTextContent("Installation");
    // A public link has no installation to rename.
    expect(within(row).queryByRole("button", { name: "Rename" })).toBeNull();
  });

  it("names access we were given by the agent's own roster row, with its imported face", async () => {
    const IMPORT_GRANT = {
      ...GRANT,
      grantId: IMPORTED.grantId,
      direction: "import" as const,
      granteePeerId: SELF.peerId,
      publicationId: THEIR_PUBLICATION.publicationId,
    };
    answers["a2a.peer.list"] = { ok: true, payload: { peers: [SELF, PEER], grants: [IMPORT_GRANT] } };
    // The operator renamed the import; the card still says "Planner".
    h.roster = h.roster.map((agent) => (agent.id === IMPORTED.localAgentId ? { ...agent, name: "Their planner" } : agent));
    renderPage(TAB.pairing);
    await settled();
    const row = grantRow(IMPORT_GRANT.grantId);
    expect(row.querySelector("[data-a2a-grant-agent]")).toHaveTextContent("Their planner");
    expect(row.querySelector('img[data-a2a-grant-face="agent"]')).toHaveAttribute("src", PLANNER_FACE);
    expect(row.querySelector("[data-a2a-grant-holder]")).toHaveTextContent("Nordvik");
    expect(row).not.toHaveTextContent("key_abcdef");
    // The imported agent's own row says the same name.
    const imported = document.querySelector(`[data-a2a-imported="${IMPORTED.localAgentId}"]`);
    expect(imported).toHaveTextContent("Their planner");
    expect(imported).not.toHaveTextContent("key_abcdef");
  });

  it("names a shared agent of ours as the roster does, and says what the other side sees", async () => {
    renderPage(TAB.pairing);
    await settled();
    const row = document.querySelector(`[data-a2a-publication="${EIRA_PUBLICATION.publicationId}"]`);
    expect(row).toHaveTextContent("Eira Lund");
    expect(row?.querySelector("img")).toHaveAttribute("src", EIRA_FACE);
    expect(row?.querySelector("[data-a2a-publication-shared-as]")).toHaveTextContent("They see it as “A shared agent”.");
    // One whose card already carries the roster's name says nothing more.
    const researcher = document.querySelector(`[data-a2a-publication="${OUR_PUBLICATION.publicationId}"]`);
    expect(researcher?.querySelector("[data-a2a-publication-shared-as]")).toBeNull();
  });
});

describe("Join a chat, on the Shared with you tab", () => {
  const INVITE = "https://theirs.example/__a2a__/join/planner/tok_en";
  const JOINED_CHAT = "agent:a2a:peer_1:planner:aa:0b9c";

  it("sends the pasted invite to the runtime and opens the chat it joined", async () => {
    answers["a2a.chat.join"] = {
      ok: true,
      payload: { sessionKey: JOINED_CHAT, importedAgentId: "a2a:peer_1:planner", agentName: "Planner" },
    };
    renderPage(TAB.sharedWithYou);
    await settled();
    const join = screen.getByRole("button", { name: "Join chat" });
    expect(join).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Invite link"), { target: { value: `  ${INVITE} ` } });
    fireEvent.click(join);
    await waitFor(() => expect(paramsFor("a2a.chat.join")).toEqual({ link: INVITE }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(chatPathForSessionKey(JOINED_CHAT)));
    expect(h.toastSuccess).toHaveBeenCalledWith("Joined Planner's chat.");
  });

  it("names the joined agent as this installation's roster does, over the other side's card", async () => {
    answers["a2a.chat.join"] = {
      ok: true,
      payload: { sessionKey: JOINED_CHAT, importedAgentId: "a2a:peer_1:planner", agentName: "Planner" },
    };
    h.roster = h.roster.map((agent) => (agent.id === "a2a:peer_1:planner" ? { ...agent, name: "Their planner" } : agent));
    renderPage(TAB.sharedWithYou);
    await settled();
    fireEvent.change(screen.getByLabelText("Invite link"), { target: { value: INVITE } });
    fireEvent.click(screen.getByRole("button", { name: "Join chat" }));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Joined Their planner's chat."));
  });

  it("keeps a refusal on screen in the page's words, and goes nowhere", async () => {
    answers["a2a.chat.join"] = {
      ok: false,
      error: { code: "INVALID_REQUEST", message: "join_no_grant", details: { reason: "join_no_grant" } },
    };
    renderPage(TAB.sharedWithYou);
    await settled();
    fireEvent.change(screen.getByLabelText("Invite link"), { target: { value: INVITE } });
    fireEvent.click(screen.getByRole("button", { name: "Join chat" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You are not connected to the agent that invite is for");
    expect(screen.getByTestId("location").textContent).toBe(TAB.sharedWithYou);
  });
});
