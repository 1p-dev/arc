/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

/**
 * The spaces step of the Add an account dialog (memory-space-providers, section 08, "From the UI"): after the
 * key is checked, the spaces it reaches come from the answer that added the account, each with a tick, its
 * projects and Use or Use and update; Continue connects the ticked ones, a refusal shows on its row, Skip
 * connects nothing, and then the last step comes. Adding and connecting are one visit.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn(), vaultCreate: vi.fn(), vaultDelete: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/vaultApi", () => ({ createVaultApi: () => ({ create: mocks.vaultCreate, delete: mocks.vaultDelete }) }));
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

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const PROVIDERS = [
  { id: "fold-cloud", name: "Fold", description: "1p's cloud memory.", runs: "outside", bills: "pay_per_use", takesSaves: true, savesFromAgents: false, connect: "token", selfRun: false, declares: DECLARES },
];
const ACCOUNT = {
  id: "fold-cloud:1", provider: "fold-cloud", providerName: "Fold", name: "Fold", own: false, host: "query.fold.example",
  runs: "outside", bills: "pay_per_use", takesSaves: true, savesFromAgents: false, place: "when-picked", stepOpen: true,
  connected: 0, connectsSpaces: true, selfRun: false, declares: DECLARES,
};
const SPACES = [
  { id: "launch", title: "Launch notes", summary: "What we decided.", owner: "Acme", level: "contribute", payer: "you" },
  { id: "readonly", title: "Style guide", summary: "Read only.", owner: "Brand team", level: "read", payer: "other" },
];
const TOKEN_REF = { source: "vault", provider: "player-one", id: "item-9" };

let spaces: unknown[] = SPACES;
let connect: (params: Record<string, unknown>) => unknown;

beforeEach(() => {
  spaces = SPACES;
  connect = (params) => ({ ok: true, payload: { memory: { name: String(params.title) } } });
  mocks.vaultCreate.mockReset().mockResolvedValue({ ok: true, item: { ref: TOKEN_REF } });
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "memory_accounts.list":
        return { ok: true, payload: { accounts: [], providers: PROVIDERS, memories: [] } };
      case "memory_accounts.add":
        return { ok: true, payload: { account: ACCOUNT, spaces } };
      case "memory_accounts.connect":
        return connect(params);
      case "memory_accounts.set_place":
        return { ok: true, payload: { account: { ...ACCOUNT, place: params.place, stepOpen: false } } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});
afterEach(() => cleanup());

const calls = (method: string) => mocks.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

/** Adds Fold with a token and waits for the step that follows the check. */
async function addFold() {
  renderAddAccount({ step: "choose", group: "memory" });
  await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
  fireEvent.click(cardOf("memory:fold-cloud"));
  fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
  fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "fold-pat-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
  await screen.findByText("Fold reaches 2 spaces");
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-space-row="${id}"]`) as HTMLElement;

describe("the spaces step", () => {
  it("lists what the key reaches, then connects the ticked space and goes on to the last step", async () => {
    await addFold();
    // One call listed the spaces and added the account: nothing else asked.
    expect(calls("memory_accounts.add")).toHaveLength(1);
    expect(within(row("launch")).getByText(/Level held: Contributor/)).toBeInTheDocument();
    expect(within(row("launch")).getByText(/Your organisation pays/)).toBeInTheDocument();
    expect(within(row("readonly")).getByText(/Level held: Viewer/)).toBeInTheDocument();
    expect(within(row("readonly")).getByText(/Paid by the space's owner/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect and continue" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Connect Launch notes" }));
    // A ticked space needs its projects before Continue.
    expect(screen.getByRole("button", { name: "Connect 1 and continue" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Support" }));
    fireEvent.click(screen.getByRole("radio", { name: /Use and update/ }));
    fireEvent.click(screen.getByRole("button", { name: "Connect 1 and continue" }));

    await screen.findByText("Fold is connected");
    expect(calls("memory_accounts.connect")).toEqual([
      { account: "fold-cloud:1", space: "launch", title: "Launch notes", projects: ["p-2"], everyProject: false, access: "update" },
    ]);
  });

  it("connects nothing on Skip and still reaches the last step", async () => {
    await addFold();
    fireEvent.click(screen.getByRole("checkbox", { name: "Connect Launch notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await screen.findByText("Fold is connected");
    expect(calls("memory_accounts.connect")).toEqual([]);
  });

  it("goes straight to the last step for an account that reaches no space", async () => {
    spaces = [];
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    fireEvent.click(cardOf("memory:fold-cloud"));
    fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "t" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
    await screen.findByText("Fold is connected");
  });

  it("shows a refusal on its row, goes on with the rest and stays until the operator moves on", async () => {
    connect = (params) =>
      params.space === "launch"
        ? { ok: false, payload: { error: "memory_space_already_connected", message: "That space is already reached here by Launch (fold:launch)." } }
        : { ok: true, payload: { memory: { name: "Style guide" } } };
    await addFold();
    for (const name of ["Connect Launch notes", "Connect Style guide"]) fireEvent.click(screen.getByRole("checkbox", { name }));
    for (const every of screen.getAllByRole("checkbox", { name: "All projects" })) fireEvent.click(every);
    fireEvent.click(screen.getByRole("button", { name: "Connect 2 and continue" }));

    expect(await within(row("launch")).findByRole("alert")).toHaveTextContent("That space is already reached here by Launch (fold:launch).");
    // The other space was connected all the same, and the step did not move on.
    await waitFor(() => expect(within(row("readonly")).getByText("Connected.")).toBeInTheDocument());
    expect(calls("memory_accounts.connect")).toHaveLength(2);
    expect(screen.queryByText("Fold is connected")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Skip the rest" }));
    await screen.findByText("Fold is connected");
  });

  it("shows a space reached here already as that, and cannot tick it", async () => {
    spaces = [
      { id: "a", title: "Connected one", summary: "", connectedHere: [{ sourceId: "s1", name: "Connected one", ref: "fold:a", manual: false, account: { id: "fold-cloud:1", name: "Fold" }, refusal: "unused" }] },
      { id: "b", title: "By hand", summary: "", connectedHere: [{ sourceId: "s2", name: "Hand source", ref: "fold:b", manual: true, refusal: "That space is already reached here by Hand source (fold:b). A space is connected once. To connect it from the account, first remove the Fold source Hand source (fold:b), from its projects' Fold sources." }] },
    ];
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    fireEvent.click(cardOf("memory:fold-cloud"));
    fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "t" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
    await screen.findByText("Fold reaches 2 spaces");
    expect(within(row("a")).getByText("Connected here as Connected one (fold:a), from Fold.")).toBeInTheDocument();
    // The runtime's own refusal, as it is, with the step that removes the source.
    expect(within(row("b")).getByText(/^That space is already reached here by Hand source \(fold:b\)\. A space is connected once\. To connect it from the account, first remove the Fold source Hand source/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("connects a memory kept here again with the projects and access it had, and asks for neither", async () => {
    const connectAgain = "Already here as the memory Kept (fold:k). Connecting it again from this account is allowed.";
    spaces = [{ id: "k", title: "Kept", summary: "", connectedHere: [{ sourceId: "s3", name: "Kept", ref: "fold:k", manual: true, memory: { id: "m-1", waiting: true }, connectAgain }], keeps: { projectIds: ["p-2"], everyProject: false } }];
    renderAddAccount({ step: "choose", group: "memory" });
    await waitFor(() => expect(hasCard("memory:fold-cloud")).toBe(true));
    fireEvent.click(cardOf("memory:fold-cloud"));
    fireEvent.change(await screen.findByLabelText("Query address"), { target: { value: "https://query.fold.example" } });
    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: "t" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Fold" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Connect Kept" }));
    expect(within(row("k")).getByText(/keeps where it is used \(Support\) and what agents may do there/)).toBeInTheDocument();
    expect(within(row("k")).queryByText("Used in")).toBeNull();
    expect(within(row("k")).queryByText("Agents may")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect 1 and continue" }));
    await screen.findByText("Fold is connected");
    // No projects and no access are named, so the runtime keeps the memory's own.
    expect(calls("memory_accounts.connect")).toEqual([{ account: "fold-cloud:1", space: "k" }]);
  });

  it("opens Use and update only at Contributor or above", async () => {
    await addFold();
    fireEvent.click(screen.getByRole("checkbox", { name: "Connect Launch notes" }));
    expect(screen.getByRole("radio", { name: /Use and update/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Connect Launch notes" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Connect Style guide" }));
    const update = screen.getByRole("radio", { name: /Use and update/ });
    expect(update).toBeDisabled();
    expect(within(update.closest("label") as HTMLElement).getByText(/Viewer level on it, and saving needs Contributor or above/)).toBeInTheDocument();
  });
});
