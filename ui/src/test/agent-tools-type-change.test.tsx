/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

const CODING_DENY = ["teammate", "ui_show"];
const WORKER = {
  agentId: "painter",
  agentProfile: "worker",
  stored: false,
  policySource: "role-default",
  group: "worker",
  alsoAllow: [] as string[],
  deny: [] as string[],
  resolved: {},
  current: {},
};
const CODING = {
  ...WORKER,
  agentProfile: "coding",
  stored: true,
  policySource: "operator-override",
  alsoAllow: ["teammate_send"],
  deny: CODING_DENY,
};
const TYPES = [
  { id: "worker", label: "Worker", noun: "a worker", description: "Executes domain work.", group: "worker", alsoAllow: [], deny: [] },
  {
    id: "coding",
    label: "Coding",
    noun: "a coding agent",
    description: "Background coding work.",
    group: "worker",
    alsoAllow: ["teammate_send"],
    deny: CODING_DENY,
  },
];

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  types: undefined as unknown,
  setAgentTools: vi.fn(async () => ({})),
  refetch: vi.fn(async () => {}),
  success: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: mocks.success, error: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({ state: mocks.state, loading: false, error: null, refetch: mocks.refetch }),
  useToolCatalogue: () => ({
    catalogue: {
      groups: [
        { id: "main", label: "Main", description: "Operator agent.", template: { profile: "full", alsoAllow: [] } },
        { id: "worker", label: "Worker", description: "Executes domain work.", template: { profile: "coding", alsoAllow: ["teammate", "ui_show"] } },
        { id: "engram", label: "Engram", description: "Reserved.", template: {} },
      ],
      ...(mocks.types ? { types: mocks.types } : {}),
      tools: [],
    },
    loading: false,
    error: null,
  }),
  setAgentTools: mocks.setAgentTools,
  clearAgentTools: vi.fn(async () => {}),
  previewStaleToolName: vi.fn(),
  removeStaleToolName: vi.fn(),
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

const picker = () => screen.getByRole("combobox", { name: "Tool group" });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

async function pick(name: string) {
  fireEvent.keyDown(picker(), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name }));
}

function show(state: Record<string, unknown>) {
  mocks.state = state;
  render(<AgentToolsTab agentId="painter" agentLabel="Painter" />);
}

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  mocks.types = TYPES;
  mocks.setAgentTools.mockClear();
  mocks.success.mockClear();
});

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

describe("the type picker", () => {
  it("offers Coding right after Worker, and shows it for a coding agent", async () => {
    show(CODING);
    expect(picker()).toHaveTextContent("Coding");
    expect(screen.getByText("Background coding work.")).toBeInTheDocument();
    fireEvent.keyDown(picker(), { key: "ArrowDown" });
    expect((await screen.findAllByRole("option")).map((row) => row.textContent)).toEqual(["Main", "Worker", "Coding", "Engram"]);
  });

  it("is the groups alone for a gateway that lists no types", async () => {
    mocks.types = undefined;
    show(CODING);
    expect(picker()).toHaveTextContent("Worker");
    fireEvent.keyDown(picker(), { key: "ArrowDown" });
    await screen.findByRole("option", { name: "Main" });
    expect(screen.queryByRole("option", { name: "Coding" })).toBeNull();
  });

  it("says why an agent cannot be made a coding agent, and does not let it be picked", async () => {
    show({ ...WORKER, typeFixedBecause: "it runs on a coding harness, which decides its tools and skills" });
    fireEvent.keyDown(picker(), { key: "ArrowDown" });
    expect(await screen.findByRole("option", { name: "Coding" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(/can't be made a coding agent: it runs on a coding harness/)).toBeInTheDocument();
  });
});

describe("making a worker a coding agent", () => {
  it("previews the type's lists, asks what it loses and keeps, then changes the type", async () => {
    show({ ...WORKER, stored: true, deny: ["exec"] });
    await pick("Coding");
    expect(screen.getByRole("button", { name: "Remove ui_show" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove exec" })).toBeInTheDocument();
    save();

    const question = await screen.findByRole("alertdialog", { name: "Make Painter a coding agent?" });
    for (const text of ["It loses", "It keeps", /starting teammates/, /tools or skills you added or denied yourself/]) {
      expect(within(question).getByText(text)).toBeInTheDocument();
    }
    expect(within(question).queryByText(/give back a tool/)).toBeNull();
    expect(mocks.setAgentTools).not.toHaveBeenCalled();
    fireEvent.click(within(question).getByRole("button", { name: "Make it a coding agent" }));

    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        profile: "coding",
        alsoAllow: ["teammate_send"],
        deny: ["exec", "teammate", "ui_show"],
        operatorDeny: ["exec"],
      }),
    );
    await waitFor(() =>
      expect(mocks.success).toHaveBeenCalledWith("Painter is now a coding agent", { description: "From its next message." }),
    );
  });

  it("does not promise to keep tools written by hand, which it replaces", async () => {
    show({ ...WORKER, policySource: "agent-config", group: null, deny: ["exec"] });
    await pick("Coding");
    save();
    const question = await screen.findByRole("alertdialog", { name: "Make Painter a coding agent?" });
    expect(within(question).getByText(/replaces its custom tools/)).toBeInTheDocument();
    expect(within(question).queryByText(/tools or skills you added or denied/)).toBeNull();
  });

  it("changes nothing when the operator keeps it, and Discard puts the lists back", async () => {
    show(WORKER);
    await pick("Coding");
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Keep as Worker" }));
    expect(mocks.setAgentTools).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(picker()).toHaveTextContent("Worker");
    expect(screen.queryByRole("button", { name: "Remove ui_show" })).toBeNull();
  });
});

describe("the way back", () => {
  it("asks, and leaves the coding type's lists behind", async () => {
    show({ ...CODING, deny: [...CODING_DENY, "exec"] });
    await pick("Worker");
    save();
    const question = await screen.findByRole("alertdialog", { name: "Make Painter a worker?" });
    expect(within(question).getByText("It gets back")).toBeInTheDocument();
    expect(within(question).getByRole("button", { name: "Keep as Coding" })).toBeInTheDocument();
    fireEvent.click(within(question).getByRole("button", { name: "Make it a worker" }));
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        profile: "worker",
        alsoAllow: [],
        deny: ["exec"],
        operatorDeny: ["exec"],
      }),
    );
  });

  it("keeps a tool the operator denied although Coding denies it too, both ways", async () => {
    show({ ...WORKER, stored: true, deny: ["ui_show"] });
    await pick("Coding");
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Make it a coding agent" }));
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        profile: "coding",
        alsoAllow: ["teammate_send"],
        deny: ["teammate", "ui_show"],
        operatorDeny: ["ui_show"],
      }),
    );
    cleanup();

    show({ ...CODING, operatorDeny: ["ui_show"] });
    await pick("Worker");
    expect(screen.getByRole("button", { name: "Remove ui_show" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove teammate" })).toBeNull();
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Make it a worker" }));
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenLastCalledWith(expect.anything(), "painter", {
        profile: "worker",
        alsoAllow: [],
        deny: ["ui_show"],
        operatorDeny: ["ui_show"],
      }),
    );
  });

  it("gives back a denied tool only when the operator takes the denial off", async () => {
    show({ ...CODING, operatorDeny: ["ui_show"] });
    await pick("Worker");
    fireEvent.click(screen.getByRole("button", { name: "Remove ui_show" }));
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Make it a worker" }));
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        profile: "worker",
        alsoAllow: [],
        deny: [],
        operatorDeny: [],
      }),
    );
  });

  it("keeps the denial when a coding agent is moved to another group, and drops it if removed", async () => {
    show({ ...CODING, operatorDeny: ["ui_show"] });
    await pick("Main");
    save();
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        group: "main",
        alsoAllow: [],
        deny: ["ui_show"],
        operatorDeny: ["ui_show"],
      }),
    );
    cleanup();

    show({ ...CODING, operatorDeny: ["ui_show"] });
    await pick("Main");
    fireEvent.click(screen.getByRole("button", { name: "Remove ui_show" }));
    save();
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenLastCalledWith(expect.anything(), "painter", {
        group: "main",
        alsoAllow: [],
        deny: [],
        operatorDeny: [],
      }),
    );
  });

  it("does not add teammate_send when the worker denied it under an oc_ spelling", async () => {
    show({ ...WORKER, stored: true, deny: ["oc_teammate_send"] });
    await pick("Coding");
    save();
    fireEvent.click(await screen.findByRole("button", { name: "Make it a coding agent" }));
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        profile: "coding",
        alsoAllow: [],
        deny: ["oc_teammate_send", "teammate", "ui_show"],
        operatorDeny: ["oc_teammate_send"],
      }),
    );
  });
});

describe("a save that is no change of type", () => {
  it("saves a coding agent's lists without asking, by its group", async () => {
    show(CODING);
    fireEvent.click(screen.getByRole("button", { name: "Remove ui_show" }));
    save();
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", {
        group: "worker",
        alsoAllow: ["teammate_send"],
        deny: ["teammate"],
      }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith("Tool configuration saved"));
  });

  it("moves an agent to another group as before", async () => {
    show(WORKER);
    await pick("Main");
    save();
    await waitFor(() =>
      expect(mocks.setAgentTools).toHaveBeenCalledWith(expect.anything(), "painter", { group: "main", alsoAllow: [], deny: [] }),
    );
  });
});
