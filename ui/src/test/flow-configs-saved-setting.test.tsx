/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A flow's run reads the settings copied into its build. After a save, the open editor says that the change waits for
 * the next build, and says it only where that is so.
 */
const h = vi.hoisted(() => ({
  /** What the read for one flow answers; a test may hold it back. */
  answer: (async () => ({ ok: true, payload: { builds: [] } })) as () => Promise<unknown>,
  gateway: { status: "connected" as const, request: vi.fn() },
  files: { downloadNamedWorkspaceFile: vi.fn(), uploadNamedWorkspaceFile: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => h.files }));
vi.mock("@/hooks/useFlows", () => {
  const flow = (name: string) => ({
    workspaceId: "ws-1",
    workspaceName: "Sample",
    name,
    path: `flows/${name}/FLOW.md`,
    shape: "state-machine",
    triggers: [],
    description: "",
  });
  const flows = [flow("sample-flow"), flow("other-flow")];
  return { useFlows: () => ({ flows, loading: false, error: null, refresh: vi.fn() }) };
});
vi.mock("@/hooks/useFlowProviders", () => {
  const providers = [
    {
      id: "p-1",
      workspaceId: "ws-1",
      name: "sample-provider",
      description: null,
      path: "providers/sample/PROVIDER.md",
      manifest: { configPath: "providers/sample/config.json" },
    },
  ];
  return { useFlowProviders: () => ({ providers, loading: false, error: null, refresh: vi.fn() }) };
});
vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(h.gateway) };
});

import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";

const LINE =
  "Saved. This flow runs on the settings from its last build, so this change can't take effect until it's built again.";
const READ = { workspaceId: "ws-1", flowName: "sample-flow", status: "built" };

/** A build whose copy the runtime stored and sealed. */
const STORED = { status: "built", retiredAt: null, artifactAvailable: true, artifact: { integrityHash: "a".repeat(64) } };
const IN_FLOW_FOLDER = { ...STORED, artifact: {} };

const answerWith = (...builds: unknown[]) => {
  h.answer = async () => ({ ok: true, payload: { builds } });
};
const readsOfOneFlow = () => h.gateway.request.mock.calls.filter(([, params]) => params?.flowName);

async function openEditor(name: string) {
  const row = (await screen.findByText(name)).closest("tr")!;
  fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
  // The page behind the dialog has a search box of its own.
  const text = within(await screen.findByRole("dialog")).getByRole("textbox");
  await waitFor(() => expect(text).toBeEnabled());
  return text;
}

async function save(text: HTMLElement, value = '{"limit": 2}') {
  fireEvent.change(text, { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(h.toast.success).toHaveBeenCalled());
}

/** Lets an answer that has come be drawn. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function renderPage() {
  render(<MemoryRouter><FlowConfigsTable /></MemoryRouter>);
}

beforeEach(() => {
  vi.clearAllMocks();
  answerWith();
  h.gateway.request.mockImplementation(async (_method: string, params?: Record<string, unknown>) =>
    params?.flowName ? h.answer() : { ok: true, payload: { builds: [] } });
  h.files.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa('{"limit": 1}') });
  h.files.uploadNamedWorkspaceFile.mockResolvedValue({});
});

describe("after a flow's setting is saved", () => {
  it("says the change waits for the next build", async () => {
    answerWith(STORED);
    renderPage();
    await save(await openEditor("sample-flow"));
    expect(await screen.findByText(LINE)).toBeInTheDocument();
    expect(h.gateway.request).toHaveBeenCalledWith("flow.builds.list", READ);
    expect(h.toast.success).toHaveBeenCalledWith("Config saved");
  });

  it("says it for a setting file that is new, too", async () => {
    answerWith(STORED);
    h.files.downloadNamedWorkspaceFile.mockRejectedValue(new Error("not found"));
    renderPage();
    await save(await openEditor("sample-flow"));
    expect(await screen.findByText(LINE)).toBeInTheDocument();
    expect(h.toast.success).toHaveBeenCalledWith("Config created");
  });

  it.each([
    ["has no accepted build", []],
    ["has a build that reads the flow's own folder", [IN_FLOW_FOLDER]],
    ["has a build whose stored copy is gone", [{ ...STORED, artifactAvailable: false }]],
    ["has only builds of a deleted flow of that name", [{ ...STORED, retiredAt: "2026-01-01T00:00:00.000Z" }]],
    ["runs on a build in its own folder, after one that was stored", [IN_FLOW_FOLDER, STORED]],
  ])("says nothing when the flow %s", async (_case, builds) => {
    answerWith(...builds);
    renderPage();
    await save(await openEditor("sample-flow"));
    await waitFor(() => expect(readsOfOneFlow()).toHaveLength(1));
    await settle();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });

  it("says nothing, and still reports the save, when the builds can't be read", async () => {
    h.answer = async () => { throw new Error("offline"); };
    renderPage();
    await save(await openEditor("sample-flow"));
    await settle();
    expect(h.toast.success).toHaveBeenCalledWith("Config saved");
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });

  it("takes the line away at the next edit", async () => {
    answerWith(STORED);
    renderPage();
    const text = await openEditor("sample-flow");
    await save(text);
    await screen.findByText(LINE);
    fireEvent.change(text, { target: { value: '{"limit": 3}' } });
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });
});

describe("Format, after a save", () => {
  it("keeps the line while the text is as it was saved", async () => {
    answerWith(STORED);
    renderPage();
    const text = await openEditor("sample-flow");
    await save(text);
    await screen.findByText(LINE);
    const saved = (text as HTMLTextAreaElement).value;
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    expect(text).toHaveValue(saved);
    expect(screen.getByText(LINE)).toBeInTheDocument();
  });

  it("doesn't bring the line back over text that isn't saved", async () => {
    answerWith(STORED);
    renderPage();
    const text = await openEditor("sample-flow");
    await save(text);
    await screen.findByText(LINE);
    fireEvent.change(text, { target: { value: '{"limit":3}' } });
    fireEvent.click(screen.getByRole("button", { name: "Format" }));
    expect(text).toHaveValue('{\n  "limit": 3\n}\n');
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });
});

describe("an answer that comes late", () => {
  let arrive: () => void;
  beforeEach(() => {
    h.answer = () => new Promise((resolve) => {
      arrive = () => resolve({ ok: true, payload: { builds: [STORED] } });
    });
  });

  it("doesn't hold up the save's own message, and draws nothing once the text was edited again", async () => {
    renderPage();
    const text = await openEditor("sample-flow");
    await save(text);
    expect(h.toast.success).toHaveBeenCalledWith("Config saved");
    fireEvent.change(text, { target: { value: '{"limit": 3}' } });
    arrive();
    await settle();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });

  it("draws nothing in another flow's editor", async () => {
    renderPage();
    await save(await openEditor("sample-flow"));
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await openEditor("other-flow");
    arrive();
    await settle();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });
});

describe("after a provider's config is saved", () => {
  it("says nothing about builds, and asks for none", async () => {
    answerWith(STORED);
    renderPage();
    await save(await openEditor("sample-provider"));
    await settle();
    expect(h.toast.success).toHaveBeenCalledWith("Config saved");
    expect(readsOfOneFlow()).toHaveLength(0);
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });
});
