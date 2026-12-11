/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectMemorySheet } from "@/components/memory-providers/ConnectMemorySheet";
import { memoryKeptAt, memoryLeavesLine } from "@/lib/memory-providers";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * Memory providers in the Add an account dialog and connecting a memory
 * (memory-space-providers, section 03): the Memory group shows once the
 * runtime offers a memory provider; Fold is added with a token that goes to
 * the vault, and its last step holds the paying use until the operator chooses; a memory is
 * connected to projects as Use, or as Use and update where the account takes
 * saves.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn(), vaultCreate: vi.fn(), vaultDelete: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({ create: mocks.vaultCreate, delete: mocks.vaultDelete }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "p-1",
    projects: [
      { id: "p-1", name: "Launches" },
      { id: "p-2", name: "Support" },
    ],
  }),
}));

const PROVIDERS = [
  {
    id: "fold-community",
    name: "Fold Community",
    description: "The open-source Fold.",
    runs: "outside",
    bills: "free",
    takesSaves: false,
    savesFromAgents: false,
    connect: "address-and-key",
  },
  {
    id: "fold-cloud",
    name: "Fold",
    description: "1p's cloud memory.",
    runs: "outside",
    bills: "pay_per_use",
    takesSaves: true,
    savesFromAgents: false,
    connect: "token",
  },
];

const FOLD_ACCOUNT = {
  id: "fold-cloud:1",
  provider: "fold-cloud",
  providerName: "Fold",
  name: "Fold",
  own: false,
  host: "query.fold.example",
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
  savesFromAgents: false,
  place: "when-picked",
  stepOpen: true,
  connected: 0,
  connectsSpaces: true,
};

const TOKEN_REF = { source: "vault", provider: "player-one", id: "item-9" };

beforeEach(() => {
  mocks.vaultCreate.mockReset().mockResolvedValue({ ok: true, item: { ref: TOKEN_REF } });
  mocks.vaultDelete.mockReset().mockResolvedValue(undefined);
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "memory_accounts.list":
        return { ok: true, payload: { accounts: [], providers: PROVIDERS, memories: [] } };
      case "memory_accounts.add":
        return { ok: true, payload: { account: FOLD_ACCOUNT, spaces: [] } };
      case "memory_accounts.set_place":
        return { ok: true, payload: { account: { ...FOLD_ACCOUNT, place: params.place, stepOpen: false } } };
      case "memory_accounts.spaces":
        return { ok: true, payload: { spaces: [{ id: "launch-notes", title: "Launch notes", summary: "What we decided." }] } };
      case "memory_accounts.connect":
        return { ok: true, payload: { memory: { name: "Launch notes" } } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const calls = (method: string) => mocks.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

describe("the Memory Accounts Add an account dialog", () => {
  it("offers Fold Community and Fold alone (zero AI providers or group rail), each with how it connects and bills", async () => {
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    expect(document.querySelector("[data-provider-group='memory']")).not.toBeNull();
    expect(document.querySelector("[data-provider-group='all']")).toBeNull();
    expect(document.querySelector("[data-provider-group='chat']")).toBeNull();
    expect(hasCard("custom")).toBe(false);
    expect(cardOf("memory:fold-cloud").querySelector("[data-billing]")).toHaveAttribute("data-billing", "pay_per_use");
    expect(cardOf("memory:fold-community").querySelector("[data-billing]")).toHaveAttribute("data-billing", "free");
    expect(cardOf("memory:fold-community")).toHaveTextContent("Address and key");
    // Fold's form asks for a personal access token, so its card says so.
    expect(cardOf("memory:fold-cloud")).toHaveTextContent("Personal access token");
    expect(calls("providers.available")).toEqual([]);
  });

  /** Fold chosen and connected with a token: the dialog is on its last step. */
  async function connectFold() {
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    fireEvent.click(cardOf("memory:fold-cloud"));
    const connect = await screen.findByRole("button", { name: "Connect Fold" });
    fireEvent.change(screen.getByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
    expect(connect).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "fold-pat-secret" } });
    fireEvent.click(connect);
  }

  it("adds Fold with a token sent to the vault, then holds the paying use until the operator says so", async () => {
    await connectFold();

    await screen.findByText("Fold is connected");
    expect(mocks.vaultCreate).toHaveBeenCalledWith(expect.objectContaining({ kind: "api-key" }), "fold-pat-secret");
    expect(calls("memory_accounts.add")).toEqual([
      { provider: "fold-cloud", url: "https://query.fold.example", credentialRef: TOKEN_REF },
    ]);
    // The token never travels to the runtime method itself.
    expect(JSON.stringify(calls("memory_accounts.add"))).not.toContain("fold-pat-secret");
    expect(screen.getByRole("button", { name: "Use automatically" })).toBeInTheDocument();
    expect(screen.getByText("1 use bills per use.")).toBeInTheDocument();
    // Fold takes no saves from Player One yet, and the step says so rather than offering it as a place to save.
    expect(screen.getByText(/Saving to it from Player One is still to come/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use it only when I pick it" }));
    await waitFor(() =>
      expect(calls("memory_accounts.set_place")).toEqual([{ id: "fold-cloud:1", place: "when-picked", confirm: true }]),
    );
  });

  it("Use automatically saves Memory as automatic, and the step has no switch to change that", async () => {
    await connectFold();
    await screen.findByText("Fold is connected");
    // The two buttons are the choice: a switch beside them would change nothing.
    const step = document.querySelector("[data-memory-last-step]") as HTMLElement;
    expect(within(step).queryByRole("switch")).toBeNull();
    expect(within(step).getByText("Memory")).toBeInTheDocument();
    // The button says what it does, and so does the line above it: one use bills.
    expect(screen.getByText("1 use bills per use.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use automatically" }));
    await waitFor(() =>
      expect(calls("memory_accounts.set_place")).toEqual([{ id: "fold-cloud:1", place: "automatic", confirm: true }]),
    );
  });

  it("takes nothing into the vault when the runtime refuses the account, and says why", async () => {
    mocks.request.mockImplementation(async (method: string) =>
      method === "memory_accounts.list"
        ? { ok: true, payload: { accounts: [], providers: PROVIDERS, memories: [] } }
        : { ok: false, payload: { error: "fold_space_token_refused", message: "Fold refused the token." } },
    );
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    fireEvent.click(cardOf("memory:fold-cloud"));
    fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Fold refused the token.");
    expect(mocks.vaultDelete).toHaveBeenCalledWith(TOKEN_REF);
  });
});

describe("connecting a memory from an account", () => {
  function open(account: { takesSaves: boolean; savesFromAgents?: boolean }) {
    render(
      <MemoryRouter>
        <ConnectMemorySheet
          account={{ id: "fold-cloud:1", name: "Fold", providerName: "Fold", savesFromAgents: false, ...account }}
          onClose={() => {}}
          onConnected={() => {}}
        />
      </MemoryRouter>,
    );
  }

  it("connects a chosen space to the chosen projects, as use and update", async () => {
    open({ takesSaves: true });
    // The projects are found by the shared search.
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search projects" }), { target: { value: "sup" } });
    expect(screen.queryByRole("checkbox", { name: "Launches" })).toBeNull();
    fireEvent.click(await screen.findByRole("radio", { name: /Launch notes/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Support" }));
    fireEvent.click(screen.getByRole("radio", { name: /Use and update/ }));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(calls("memory_accounts.connect")).toEqual([
        {
          account: "fold-cloud:1",
          space: "launch-notes",
          title: "Launch notes",
          projects: ["p-2"],
          everyProject: false,
          access: "update",
        },
      ]),
    );
  });

  it("falls back to Use when the space picked after Use and update is held below Contributor", async () => {
    const answered = mocks.request.getMockImplementation() as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) =>
      method === "memory_accounts.spaces"
        ? {
            ok: true,
            payload: {
              spaces: [
                { id: "alpha", title: "Alpha", summary: "", level: "edit" },
                { id: "beta", title: "Beta", summary: "", level: "read" },
              ],
            },
          }
        : answered(method, params),
    );
    open({ takesSaves: true });
    fireEvent.click(await screen.findByRole("radio", { name: /Alpha/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Use and update/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Beta/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All projects" }));
    expect(screen.getByRole("radio", { name: /Use and update/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(calls("memory_accounts.connect")).toEqual([expect.objectContaining({ space: "beta", access: "use" })]));
  });

  it("offers only use for an account whose memories take no saves", async () => {
    open({ takesSaves: false });
    await screen.findByRole("radio", { name: /Launch notes/ });
    const update = screen.getByRole("radio", { name: /Use and update/ });
    expect(update).toBeDisabled();
    expect(within(update.closest("label") as HTMLElement).getByText(/searched and read, not saved to/)).toBeInTheDocument();
  });
});

describe("what the pages say about where a memory is kept", () => {
  it("names the provider outside the instance and what leaves for it, saves only where agents can make them", () => {
    const fold = { runs: "outside" as const, providerName: "Fold", selfRun: false, takesSaves: true, savesFromAgents: false };
    expect(memoryKeptAt(fold)).toBe("Kept at Fold, outside this instance.");
    expect(memoryLeavesLine(fold)).toBe("Searches in its projects send their text to Fold.");
    expect(memoryLeavesLine({ ...fold, savesFromAgents: true })).toBe(
      "Searches in its projects send their text to Fold, and saves send their notes.",
    );
    const server = {
      runs: "outside" as const,
      providerName: "Fold Community",
      selfRun: true,
      host: "fold.example.org",
      takesSaves: false,
      savesFromAgents: false,
    };
    expect(memoryKeptAt(server)).toBe("Kept on your Fold Community server at fold.example.org.");
    expect(memoryLeavesLine(server)).toBe("Searches in its projects send their text to fold.example.org.");
    expect(memoryLeavesLine({ runs: "instance", providerName: "Chat index", takesSaves: false, savesFromAgents: false })).toBeNull();
  });
});
