/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every list on the Connections page keyed on something that cannot repeat.
 *
 * WHY THIS IS ITS OWN FILE AND NOT A STYLE NOTE. React's duplicate-sibling-key
 * warning is DEVELOPMENT-only. In a production build the undefined behaviour it
 * warns about is not a warning at all: on 2026-09-20 a Sidekick session left
 * a panel painted with its fiber gone -- every control dead, nothing logged,
 * the handler firing correctly and changing nothing on screen. So the honest
 * check is a test that fails loudly in development for a defect that is silent
 * where it matters.
 *
 * THE FIXTURE IS THE ONE THAT WOULD HAVE CAUGHT IT. Two different peers each
 * publishing an agent called `researcher`, each with an import of their own.
 * `hostAgentId` is the tempting key on a publication row and on an imported
 * one, and it repeats here; the page keys on `publicationId`, `localAgentId`,
 * `grantId` and `requestId`, which the runtime mints and which cannot. A
 * display name would repeat too, and so would an index after a filter.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request, on: () => () => {} } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import Connections from "@/pages/Connections";

const NOW = Date.now();

/** Two peers, and everything below exists once for each of them. */
const PEERS = [
  { peerId: "peer_1", keyId: "key_aaaaaaaaaaaaaaaa", label: "Nordvik", isSelf: false, createdAtMs: NOW },
  { peerId: "peer_2", keyId: "key_bbbbbbbbbbbbbbbb", label: "Ostra", isSelf: false, createdAtMs: NOW },
];

/**
 * THE SAME `hostAgentId` ON BOTH, and the same display name with it. The
 * publication ids differ because the runtime mints one per (peer, agent), which
 * is exactly the fact the page's keys rest on.
 */
const PUBLICATIONS = [
  {
    publicationId: "pub_1",
    hostPeerId: "peer_1",
    hostAgentId: "researcher",
    isLocal: false,
    displayName: "Researcher",
    createdAtMs: NOW,
  },
  {
    publicationId: "pub_2",
    hostPeerId: "peer_2",
    hostAgentId: "researcher",
    isLocal: false,
    displayName: "Researcher",
    createdAtMs: NOW,
  },
];

const GRANTS = [
  {
    grantId: "grant_1",
    direction: "import" as const,
    granteePeerId: "peer_self",
    publicationId: "pub_1",
    state: "active" as const,
    createdAtMs: NOW,
  },
  {
    grantId: "grant_2",
    direction: "import" as const,
    granteePeerId: "peer_self",
    publicationId: "pub_2",
    state: "active" as const,
    createdAtMs: NOW,
  },
];

const IMPORTED = [
  {
    localAgentId: "nordvik-researcher",
    grantId: "grant_1",
    peerId: "peer_1",
    publicationId: "pub_1",
    dispatchable: true,
    createdAtMs: NOW,
  },
  {
    // The suffixed id `firstFreeAgentId` mints when two imports would collide.
    localAgentId: "ostra-researcher",
    grantId: "grant_2",
    peerId: "peer_2",
    publicationId: "pub_2",
    dispatchable: true,
    createdAtMs: NOW,
  },
];

const REQUESTS = [
  {
    requestId: "req_1",
    direction: "export" as const,
    granteePeerId: "peer_1",
    publicationId: "pub_1",
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    expiresAtMs: NOW + 600_000,
    holdsCode: false,
  },
  {
    requestId: "req_2",
    direction: "export" as const,
    granteePeerId: "peer_2",
    publicationId: "pub_2",
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    expiresAtMs: NOW + 600_000,
    holdsCode: false,
  },
];

const LISTS: Record<string, unknown> = {
  "a2a.publication.list": { publications: PUBLICATIONS },
  "a2a.pair.list": { requests: REQUESTS, peers: PEERS, publications: PUBLICATIONS },
  "a2a.peer.list": { peers: PEERS, grants: GRANTS },
  "a2a.imported.list": { imported: IMPORTED, peers: PEERS, publications: PUBLICATIONS },
  "shares.list": { ok: true, shares: [] },
  "shares.requests.list": { ok: true, requests: [] },
};

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.request.mockReset();
  h.request.mockImplementation(async (method: string) => ({ ok: true, payload: LISTS[method] ?? {} }));
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleError.mockRestore();
  cleanup();
});

/**
 * The page is tabbed, so the lists are spread over the routes and each has to
 * be drawn to be checked. Every tab with a list is visited, including the two
 * this fixture leaves empty: a tab added later with a list of its own is then
 * covered by the warning check the moment somebody gives this fixture a row.
 */
const TABS: ReadonlyArray<readonly [name: string, path: string, rows: Record<string, number>]> = [
  ["Shared by you", "/admin/agent-sharing", {}],
  ["Shared with you", "/admin/agent-sharing/shared-with-you", {}],
  ["Requests", "/admin/agent-sharing/requests", { "[data-a2a-request]": 2 }],
  ["Pairing", "/admin/agent-sharing/pairing", { "[data-a2a-imported]": 2, "[data-a2a-grant]": 2 }],
];

describe("the Connections page's list keys", () => {
  it.each(TABS)("logs no duplicate-key warning on %s when two peers publish the same agent id", async (_name, path, rows) => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <Connections />
      </MemoryRouter>,
    );

    // The control: both rows of each list actually rendered, so a page that
    // showed one of them, or none, cannot pass this by being quiet.
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
    for (const [selector, count] of Object.entries(rows)) {
      await waitFor(() => expect(document.querySelectorAll(selector)).toHaveLength(count));
    }
    if (rows["[data-a2a-imported]"]) {
      expect(screen.getAllByText("Researcher").length).toBeGreaterThanOrEqual(2);
    }

    const warnings = consoleError.mock.calls
      .map((call) => call.map((part) => String(part)).join(" "))
      .filter((line) => /same key|duplicate key|Encountered two children/i.test(line));
    expect(warnings, warnings.join("\n")).toEqual([]);
  });

  it("draws every keyed list somewhere, so no list escapes the check above", () => {
    const covered = new Set(TABS.flatMap(([, , rows]) => Object.keys(rows)));
    expect([...covered].sort()).toEqual(["[data-a2a-grant]", "[data-a2a-imported]", "[data-a2a-request]"]);
  });
});
