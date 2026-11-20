/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * A memory account added again with a new key (memory_accounts.add's `leftOnOldKey`): the memories connected
 * from it that the key did not reach still search with the key they had, and the dialog says which, by title
 * and ref, with the step that moves each and Connect again where the memory's space is known. Nothing shows
 * when every memory moved.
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
  useProject: () => ({ enabled: true, ready: true, allProjects: false, scopeProjectId: "p-1", projects: [{ id: "p-1", name: "Launches" }] }),
}));

const FOLD = {
  id: "fold-cloud",
  name: "Fold",
  description: "Cloud memory.",
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
  savesFromAgents: false,
  connect: "token",
};

const ACCOUNT = {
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
  stepOpen: false,
  connected: 2,
  connectsSpaces: true,
};

/** Two memories connected from the account, as the list gives them. */
const MEMORIES = [
  { id: "mem-launch", name: "Launch notes", ref: "fold:launch-notes", space: "space-launch", account: { id: ACCOUNT.id, name: "Fold" } },
  { id: "mem-support", name: "Support", ref: "fold:support", space: "space-support", account: { id: ACCOUNT.id, name: "Fold" } },
];

const LEFT = [
  { id: "mem-launch", title: "Launch notes", sourceId: "src-launch", code: "fold_project_unavailable", message: "agent words" },
  { id: "mem-support", title: "Support", sourceId: "src-support", code: "memory_index_record_not_here", message: "agent words" },
];

function answer(add: Record<string, unknown>) {
  mocks.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "memory_accounts.list":
        return { ok: true, payload: { accounts: [ACCOUNT], providers: [FOLD], memories: MEMORIES } };
      case "memory_accounts.add":
        return { ok: true, payload: { account: ACCOUNT, spaces: [], ...add } };
      case "memory_accounts.connect":
        return { ok: true, payload: { memory: MEMORIES[0] } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
}

beforeEach(() => {
  mocks.vaultCreate.mockReset().mockResolvedValue({ ok: true, item: { ref: { source: "vault", provider: "player-one", id: "item-2" } } });
  mocks.vaultDelete.mockReset().mockResolvedValue(undefined);
  mocks.request.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const calls = (method: string) => mocks.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const notice = () => document.querySelector<HTMLElement>("[data-memories-left-on-old-key]");
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-left-on-old-key="${id}"]`) as HTMLElement;

/** Fold added again from the dialog's Memory group, with a new token. */
async function addFoldAgain() {
  renderAddAccount({ step: "choose", group: "memory" });
  await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
  fireEvent.click(cardOf("memory:fold-cloud"));
  fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
  fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "fold-pat-new" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
}

describe("a memory account's key changed on the Accounts page", () => {
  it("lists each memory left on its old key with its ref and its step, and connects one again", async () => {
    answer({ leftOnOldKey: LEFT });
    await addFoldAgain();
    await screen.findByText("Fold is connected");
    const section = notice() as HTMLElement;
    const heading = within(section).getByRole("heading", { name: "2 memories are still on their old key" });
    // The form that held the focus is gone: the notice takes it, so a reader announces it and Tab goes on from it.
    expect(heading).toHaveFocus();
    expect(screen.getByRole("region", { name: "2 memories are still on their old key" })).toBe(section);

    const launch = rowOf("mem-launch");
    expect(launch).toHaveTextContent("Launch notes");
    expect(launch).toHaveTextContent("fold:launch-notes");
    expect(launch).toHaveTextContent(
      "Fold at query.fold.example did not open it with the account's key. Once the key reaches it, add the account again with the same key, or connect it again. Or give the account a key that reaches it.",
    );
    const support = rowOf("mem-support");
    expect(support).toHaveTextContent("fold:support");
    expect(support).toHaveTextContent("It has no record of its own at query.fold.example, so it was left as it was. Connect it again to move it.");
    // The runtime's message is the agent's, naming the call: the operator reads the plain step.
    expect(section).not.toHaveTextContent("agent words");

    const again = within(support).getByRole("button", { name: "Connect again" });
    expect(again).toHaveAccessibleDescription("Support");
    again.focus();
    fireEvent.click(again);
    await waitFor(() => expect(calls("memory_accounts.connect")).toEqual([{ account: "fold-cloud:1", space: "space-support" }]));
    const moved = await within(support).findByText("Connected again, on the account's key.");
    expect(moved).toHaveFocus();
    expect(within(support).queryByRole("button")).toBeNull();
    expect(within(section).getByRole("heading")).toHaveTextContent("1 memory is still on its old key");
    expect(within(launch).getByRole("button", { name: "Connect again" })).toBeEnabled();
  });

  it("says the same on the spaces step and the last step, keeping what was connected again", async () => {
    answer({ leftOnOldKey: LEFT, spaces: [{ id: "space-new", title: "Roadmap", summary: "" }] });
    await addFoldAgain();
    await screen.findByText("Fold reaches 1 space");
    expect(within(notice() as HTMLElement).getByRole("heading")).toHaveFocus();
    fireEvent.click(within(rowOf("mem-launch")).getByRole("button", { name: "Connect again" }));
    await within(rowOf("mem-launch")).findByText("Connected again, on the account's key.");
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await screen.findByText("Fold is connected");
    expect(rowOf("mem-launch")).toHaveTextContent("Connected again, on the account's key.");
    expect(within(notice() as HTMLElement).getByRole("heading")).toHaveTextContent("1 memory is still on its old key");
  });

  it("shows nothing when every memory moved onto the new key", async () => {
    answer({});
    await addFoldAgain();
    await screen.findByText("Fold is connected");
    expect(notice()).toBeNull();
    expect(screen.queryByText(/old key/)).toBeNull();
  });
});
