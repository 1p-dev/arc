/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settings > Computer on a harness agent's page (design `agents-ui`, step 6): the computer it runs on, its folder,
 * and what it may change as one choice (`mayChange`: nothing, its folder, anything). The page sends `mayChange`
 * and `machine`, never `reach` or `readOnly`, and says where the limit is from where the agent runs.
 */

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const copied = vi.hoisted(() => vi.fn());
const selectMock = vi.hoisted(() => ({ placeholder: undefined as string | undefined }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/lib/copy-text", () => ({ copyText: copied }));
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { data: null, loading: false, error: null, on: vi.fn(() => () => {}), refresh: vi.fn() },
}));
// The popup select is Radix's business; a native one stands in so the choices can be driven.
// Radix Select treats `value=""` as nothing selected (showing its placeholder); a native <select> needs a hidden
// empty option so jsdom does not auto-select the first real <option>.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, disabled, children }: { value: string; onValueChange: (value: string) => void; disabled?: boolean; children: ReactNode }) => {
    selectMock.placeholder = undefined;
    return (
      <select
        aria-label="Computer"
        data-select-value={value}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value)}
      >
        {value === "" ? <option value="" disabled hidden /> : null}
        {children}
      </select>
    );
  },
  SelectTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => {
    selectMock.placeholder = placeholder;
    return null;
  },
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}));

import { GatewayContext } from "@/gateway/store";
import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessComputerSection } from "@/pages/agents/harness/HarnessComputerSection";

const HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null,
  home: "/data/workspaces/robin",
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

const CHOICES = {
  harnesses: ["claude"],
  readOnly: { claude: true },
  mcpServers: [],
  machines: ["runner-host"],
  mayChange: ["nothing", "folder", "anything"],
  models: { models: [] },
};

function renderSection(
  options: { agentId?: string; agentName?: string; harness?: Partial<AgentHarness>; choices?: Record<string, unknown>; get?: unknown; set?: unknown } = {},
) {
  const initialAgentId = options.agentId ?? "robin";
  const request = vi.fn(async (method: string, _params?: unknown) =>
    method === "agent.harness.get"
      ? (options.get ?? { ok: true, payload: { choices: { ...CHOICES, ...options.choices } } })
      : (options.set ?? { ok: true, payload: { agentId: initialAgentId, changed: [] } }),
  );
  const initialHarness = { ...HARNESS, ...options.harness };
  const view = render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ request } as never}>
        <HarnessComputerSection agentId={initialAgentId} agentName={options.agentName} harness={initialHarness} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return Object.assign(request, {
    rerenderHarness: (next: Partial<AgentHarness>, nextAgent?: { agentId?: string; agentName?: string }) => {
      view.rerender(
        <MemoryRouter>
          <GatewayContext.Provider value={{ request } as never}>
            <HarnessComputerSection
              agentId={nextAgent?.agentId ?? initialAgentId}
              agentName={nextAgent?.agentName ?? options.agentName}
              harness={{ ...initialHarness, ...next }}
            />
          </GatewayContext.Provider>
        </MemoryRouter>,
      );
    },
  });
}

const lastSet = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === "agent.harness.set").at(-1)?.[1];
const radios = () => within(screen.getByRole("group", { name: "What it may change" }));
const RESTART = "Saving restarts its open sessions at their next message.";

beforeEach(() => {
  vi.clearAllMocks();
  selectMock.placeholder = undefined;
});
afterEach(cleanup);

describe("Settings > Computer on a harness agent", () => {
  it("shows where it runs, its folder, and the three choices with its folder chosen", async () => {
    renderSection();

    expect(screen.getByRole("region", { name: "Computer" })).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText("To use another harness, make a new agent.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Computer" })).toHaveValue("__arc__");
    expect(screen.getByText("/data/workspaces/robin")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in Workspace" })).toHaveAttribute("href", "/agents/robin/workspace");
    expect(radios().getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Nothing (read only)", "Its folder", "Anything"]);
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(screen.getByText("Its harness's own permission prompts are approved automatically.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("copies the folder's path", async () => {
    renderSection();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(copied).toHaveBeenCalledWith("/data/workspaces/robin", "Folder path");
  });

  it("describes the choice by its group, and says the container is the limit on Arc's own computer", async () => {
    renderSection();

    const group = screen.getByRole("group", { name: "What it may change" });
    const hint = document.getElementById(group.getAttribute("aria-describedby") ?? "");
    expect(hint).toHaveTextContent("the container is the limit");
    expect(hint).toHaveTextContent("The folder limit holds on a paired computer.");
  });

  it("sends only mayChange for read only, and says it restarts its open sessions", async () => {
    const request = renderSection();
    await waitFor(() => expect(request).toHaveBeenCalledWith("agent.harness.get", expect.anything()));

    fireEvent.click(radios().getByRole("radio", { name: "Nothing (read only)" }));
    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent(RESTART);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "nothing" } }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
  });

  it("sends only mayChange for anything, with no word about restarts, and the operator needs no card", async () => {
    const request = renderSection();

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    expect(screen.getByText(/install tools and change any file the container holds/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]")).not.toHaveTextContent("restarts");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "anything" } }));
    // The page's own call, not the agent tool: nothing here asks for a reason or waits on a card.
    expect(request).not.toHaveBeenCalledWith("harness_agent_update", expect.anything());
  });

  it("offers no read only where the harness has none, says why, and cannot send it", async () => {
    const request = renderSection({ choices: { readOnly: { claude: false } } });

    await waitFor(() => expect(radios().getByRole("radio", { name: "Nothing (read only)" })).toBeDisabled());
    expect(screen.getByText(/Claude Code has no read-only mode, so Nothing is not offered/)).toBeInTheDocument();
    fireEvent.click(radios().getByRole("radio", { name: "Nothing (read only)" }));
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(request.mock.calls.filter(([method]) => method === "agent.harness.set")).toEqual([]);
  });

  it("offers only the values the runtime lists", async () => {
    renderSection({ choices: { mayChange: ["folder", "nothing"] } });

    await waitFor(() => expect(radios().queryByRole("radio", { name: "Anything" })).toBeNull());
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeInTheDocument();
  });

  it("never sends the columns it is stored in, whatever is chosen", async () => {
    const request = renderSection();

    for (const name of ["Nothing (read only)", "Anything"]) {
      fireEvent.click(radios().getByRole("radio", { name }));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "agent.harness.set").length).toBeGreaterThan(0));
      for (const [method, params] of request.mock.calls) {
        if (method !== "agent.harness.set") continue;
        expect(Object.keys((params as { harness: object }).harness), name).not.toContain("reach");
        expect(Object.keys((params as { harness: object }).harness), name).not.toContain("readOnly");
      }
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    }
  });

  it("is empty for a row stored some other way, an older build's read only with computer reach, until the choice is changed", async () => {
    renderSection({ harness: { mayChange: "nothing", readOnly: true, reach: "computer" } });

    expect(radios().getByRole("radio", { name: "Nothing (read only)" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("warns before saving when moving an anything coder to a paired computer, omits mayChange so runtime narrows it, and shows the scopeNarrowed notice after saving", async () => {
    const scopeNarrowed = {
      from: "anything" as const,
      to: "folder" as const,
      machine: "runner-host",
      reason: "moved to runner-host; set anything again to keep it there",
      message: "may change: folder (moved to runner-host; set anything again to keep it there)",
    };
    const request = renderSection({
      harness: { mayChange: "anything", reach: "computer" },
      set: {
        ok: true,
        payload: {
          agentId: "robin",
          changed: ["machine", "reach"],
          harness: { ...HARNESS, machine: "runner-host", mayChange: "folder", reach: "folder" },
          scopeNarrowed,
        },
      },
    });
    await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "runner-host" } });

    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    const beforeNotice = document.querySelector('[data-move-scope-notice="before-save"]') as HTMLElement;
    expect(beforeNotice).not.toBeNull();
    expect(beforeNotice).toHaveTextContent("Moving it to runner-host limits it to its folder. You can set it back after.");
    expect(within(beforeNotice).getByRole("button", { name: "Keep Anything" })).toBeInTheDocument();
    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent(
      "New chats start on runner-host. A reply robin is writing now stops. Chats already started on Arc's own computer can't continue unless you move robin back.",
    );
    expect(bar).not.toHaveTextContent(RESTART);
    expect(screen.getByText(/its folder and the extra folders it is given on runner-host/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "runner-host" } }));

    const afterNotice = await waitFor(() => {
      const el = document.querySelector('[data-move-scope-notice="after-save"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(afterNotice).toHaveTextContent("Moved to runner-host. Limited to its folder.");
    expect(document.querySelector('[data-move-scope-notice="before-save"]')).toBeNull();

    // Refreshing the saved harness keeps the post-save notice visible until the person acts on it.
    request.rerenderHarness({ machine: "runner-host", mayChange: "folder", reach: "folder", home: undefined });
    expect(document.querySelector('[data-move-scope-notice="after-save"]')).toHaveTextContent(
      "Moved to runner-host. Limited to its folder.",
    );

    fireEvent.click(within(afterNotice).getByRole("button", { name: "Set to Anything" }));
    expect(document.querySelector('[data-move-scope-notice="after-save"]')).toBeNull();
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "anything" } }));
  });

  it("lets Keep Anything send mayChange: anything explicitly on a machine move", async () => {
    const request = renderSection({
      harness: { machine: "runner-host", mayChange: "anything", reach: "computer", home: undefined },
      choices: { machines: ["runner-host", "studio-linux"] },
    });
    await waitFor(() => expect(screen.getByRole("option", { name: "studio-linux" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "studio-linux" } });
    const beforeNotice = document.querySelector('[data-move-scope-notice="before-save"]') as HTMLElement;
    expect(beforeNotice).toHaveTextContent("Moving it to studio-linux limits it to its folder. You can set it back after.");

    fireEvent.click(within(beforeNotice).getByRole("button", { name: "Keep Anything" }));
    expect(document.querySelector('[data-move-scope-notice="before-save"]')).toBeNull();
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "studio-linux", mayChange: "anything" } }),
    );
    expect(document.querySelector('[data-move-scope-notice="after-save"]')).toBeNull();
  });

  it("does not narrow or warn when moving back to the current computer or Arc's own computer", async () => {
    renderSection({
      harness: { machine: "runner-host", mayChange: "anything", reach: "computer", home: undefined },
      choices: { machines: ["runner-host", "studio-linux"] },
    });
    await waitFor(() => expect(screen.getByRole("option", { name: "studio-linux" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "studio-linux" } });
    expect(document.querySelector('[data-move-scope-notice="before-save"]')).not.toBeNull();

    // Returning to the saved computer restores Anything and clears the draft.
    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "runner-host" } });
    expect(document.querySelector('[data-move-scope-notice="before-save"]')).toBeNull();
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();

    // Moving to Arc's own computer does not narrow Anything.
    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "__arc__" } });
    expect(screen.getByText(/^New chats start on Arc's own computer\./)).toHaveTextContent(
      "Chats already started on runner-host can't continue unless you move robin back.",
    );
    expect(document.querySelector('[data-move-scope-notice="before-save"]')).toBeNull();
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();
  });

  it("sends only the computer when it was already kept to its folder", async () => {
    const request = renderSection();
    await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "runner-host" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "runner-host" } }));
  });

  it("on a paired computer names its folder there, offers no copy of a path here, and says the folder limit holds", () => {
    renderSection({ harness: { machine: "runner-host", home: undefined } });

    expect(screen.getByRole("combobox", { name: "Computer" })).toHaveValue("runner-host");
    expect(screen.getByText("Its own folder on runner-host")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    expect(screen.getByText(/on runner-host, and no others/)).toBeInTheDocument();
  });

  it("says so, with a link, when no computer is paired", async () => {
    renderSection({ choices: { machines: [] } });

    const line = await screen.findByText(/No computers are paired yet/);
    expect(within(line).getByRole("link", { name: "Admin › Devices" })).toHaveAttribute("href", "/admin/devices");
  });

  it("keeps the draft and says the runtime's refusal when a change is refused", async () => {
    renderSection({ set: { ok: false, payload: { error: "harness_reach_operator", message: "Only the operator widens this." } } });

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Only the operator widens this."));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("goes back to what is saved on Discard", () => {
    renderSection();

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  describe("harness signed in on a computer (ownSignIn)", () => {
    const ANTIGRAVITY: Partial<AgentHarness> = {
      id: "antigravity",
      displayName: "Antigravity CLI",
      ownSignIn: true,
      machine: "runner-host",
      home: undefined,
    };

    it("does not offer Arc's own computer and offers only paired computers", async () => {
      renderSection({
        harness: ANTIGRAVITY,
        choices: { machines: ["runner-host", "lab-mac"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "lab-mac" })).toBeInTheDocument());
      const select = screen.getByRole("combobox", { name: "Computer" });
      expect(select).toHaveValue("runner-host");
      expect(within(select).queryByRole("option", { name: "Arc's own computer" })).toBeNull();
      expect(within(select).getAllByRole("option").map((opt) => opt.textContent)).toEqual(["runner-host", "lab-mac"]);
      expect(document.querySelector("[data-harness-machine-required]")).toBeNull();
    });

    it("preselects nothing when stored value is none, even when exactly one computer is paired", async () => {
      const request = renderSection({
        harness: { ...ANTIGRAVITY, machine: null },
        choices: { machines: ["runner-host"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
      const select = screen.getByRole("combobox", { name: "Computer" }) as HTMLSelectElement;
      expect(within(select).queryByRole("option", { name: "Arc's own computer" })).toBeNull();
      expect(within(select).getAllByRole("option").map((opt) => opt.textContent)).toEqual(["runner-host"]);
      expect(select).toHaveAttribute("data-select-value", "");
      expect(select).toHaveValue("");
      expect(selectMock.placeholder).toBe("Choose a computer");
      expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();

      // Choosing the paired computer lets the operator save it.
      fireEvent.change(select, { target: { value: "runner-host" } });
      expect(select).toHaveValue("runner-host");
      // It ran nowhere before, so there is no old computer to name.
      expect(screen.getByText(/^New chats start on runner-host\./).textContent).toBe(
        "New chats start on runner-host. A reply robin is writing now stops.",
      );
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "runner-host" } }));
    });

    it("preselects nothing when stored value is none and several computers are paired", async () => {
      renderSection({
        harness: { ...ANTIGRAVITY, machine: null },
        choices: { machines: ["runner-host", "lab-mac"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "lab-mac" })).toBeInTheDocument());
      const select = screen.getByRole("combobox", { name: "Computer" });
      expect(within(select).queryByRole("option", { name: "Arc's own computer" })).toBeNull();
      expect(within(select).getAllByRole("option").map((opt) => opt.textContent)).toEqual(["runner-host", "lab-mac"]);
      expect(select).toHaveAttribute("data-select-value", "");
      expect(select).toHaveValue("");
      expect(selectMock.placeholder).toBe("Choose a computer");
      expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    });

    it("disables the picker when 0 computers are paired, shows the notice and Devices link, and still saves other settings", async () => {
      const request = renderSection({
        agentName: "Robin",
        harness: { ...ANTIGRAVITY, machine: null },
        choices: { machines: [] },
      });

      const line = await screen.findByText(/No computers are paired yet/);
      expect(within(line).getByRole("link", { name: "Admin › Devices" })).toHaveAttribute("href", "/admin/devices");

      const notice = document.querySelector('[data-harness-machine-required="stored-none"]') as HTMLElement;
      expect(notice).not.toBeNull();
      expect(notice).toHaveTextContent(
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, and Robin has no computer set. The operator can choose one on the agent's page.",
      );

      const select = screen.getByRole("combobox", { name: "Computer" });
      expect(select).toBeDisabled();
      expect(select).toHaveAttribute("data-select-value", "");
      expect(select).toHaveValue("");
      expect(selectMock.placeholder).toBe("Choose a computer");
      expect(within(select).queryAllByRole("option")).toEqual([]);

      fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "anything" } }));
      await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    });

    it.each([
      ["null", null],
      ["empty string", ""],
      ["local", "local"],
    ] as const)(
      "shows the start sentence above the picker when stored machine is %s and still saves other settings",
      async (_label, storedMachine) => {
        const request = renderSection({
          agentName: "Robin",
          harness: { ...ANTIGRAVITY, machine: storedMachine },
          choices: { machines: ["runner-host"] },
        });

        await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
        const notice = document.querySelector('[data-harness-machine-required="stored-none"]') as HTMLElement;
        expect(notice).not.toBeNull();
        expect(notice).toHaveTextContent(
          "Antigravity CLI runs only on a paired computer where its own sign-in was made, and Robin has no computer set. The operator can choose one on the agent's page.",
        );

        const select = screen.getByRole("combobox", { name: "Computer" }) as HTMLSelectElement;
        expect(notice.compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(select).toHaveAttribute("data-select-value", "");
        expect(select).toHaveValue("");
        expect(within(select).queryByRole("option", { name: "local" })).toBeNull();
        expect(screen.getByText("Its folder on the chosen computer")).toBeInTheDocument();
        expect(screen.queryByText("Its folder on Arc's own computer")).toBeNull();
        expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();

        // Other settings on the page still save without sending machine.
        fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
        fireEvent.click(screen.getByRole("button", { name: "Apply" }));
        await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "anything" } }));
        await waitFor(() => expect(toasts.success).toHaveBeenCalled());
      },
    );

    it.each([
      ["null", null],
      ["local", "local"],
    ] as const)(
      "discards a drafted computer back to empty without sending machine when stored value is %s",
      async (_label, storedMachine) => {
        const request = renderSection({
          harness: { ...ANTIGRAVITY, machine: storedMachine },
          choices: { machines: ["runner-host"] },
        });

        await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
        const select = screen.getByRole("combobox", { name: "Computer" });
        fireEvent.change(select, { target: { value: "runner-host" } });
        expect(select).toHaveValue("runner-host");
        expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        expect(select).toHaveAttribute("data-select-value", "");
        expect(select).toHaveValue("");
        expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
        expect(request.mock.calls.filter(([method]) => method === "agent.harness.set")).toEqual([]);
      },
    );

    it("resets a drafted Arc's own computer immediately when switching from an endpoint agent to an ownSignIn agent on the same computer", async () => {
      const request = renderSection({
        agentId: "codex-agent",
        harness: { id: "codex", displayName: "Codex", machine: "runner-host", mayChange: "folder", home: undefined },
        choices: { machines: ["runner-host", "lab-mac"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "lab-mac" })).toBeInTheDocument());
      fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "__arc__" } });
      expect(screen.getByRole("combobox", { name: "Computer" })).toHaveValue("__arc__");
      expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();

      // Switch in-place (without remounting) to an ownSignIn agent saved on the exact same computer and mayChange.
      request.rerenderHarness(
        { ...ANTIGRAVITY, machine: "runner-host", mayChange: "folder" },
        { agentId: "agy-agent", agentName: "Antigravity" },
      );

      const select = screen.getByRole("combobox", { name: "Computer" });
      expect(select).toHaveAttribute("data-select-value", "runner-host");
      expect(select).toHaveValue("runner-host");
      expect(within(select).queryByRole("option", { name: "Arc's own computer" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
      expect(request.mock.calls.filter(([method]) => method === "agent.harness.set")).toEqual([]);
    });

    it("shows the runtime refusal message verbatim when save is refused with harness_machine_required", async () => {
      const runtimeMessage =
        "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: runner-host or lab-mac. Nothing was changed.";
      renderSection({
        harness: ANTIGRAVITY,
        choices: { machines: ["runner-host", "lab-mac"] },
        set: {
          ok: false,
          payload: {
            error: "harness_machine_required",
            message: runtimeMessage,
          },
        },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "lab-mac" })).toBeInTheDocument());
      fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "lab-mac" } });
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveAttribute("data-harness-machine-required", "refusal");
      expect(alert).toHaveTextContent(runtimeMessage);
      expect(toasts.error).toHaveBeenCalledWith(runtimeMessage);
      // Draft is kept until changed or discarded.
      expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows Its folder on the chosen computer without Copy even if a local home path is present on an unplaced ownSignIn harness", async () => {
      renderSection({
        harness: { ...ANTIGRAVITY, machine: null, home: "/data/workspaces/robin" },
        choices: { machines: ["runner-host"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
      expect(screen.getByText("Its folder on the chosen computer")).toBeInTheDocument();
      expect(screen.queryByText("/data/workspaces/robin")).toBeNull();
      expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    });

    it("keeps other harnesses unchanged with Arc's own computer offered and selected by default", async () => {
      renderSection({
        harness: { id: "codex", displayName: "Codex", machine: null, home: undefined },
        choices: { machines: ["runner-host"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
      const select = screen.getByRole("combobox", { name: "Computer" });
      expect(within(select).getByRole("option", { name: "Arc's own computer" })).toBeInTheDocument();
      expect(select).toHaveValue("__arc__");
      expect(selectMock.placeholder).toBeUndefined();
      expect(screen.getByText("Its folder on Arc's own computer")).toBeInTheDocument();
      expect(document.querySelector("[data-harness-machine-required]")).toBeNull();
    });

    it("states that you or the agent can change which computer it runs on", async () => {
      renderSection({
        harness: ANTIGRAVITY,
        choices: { machines: ["runner-host"] },
      });

      await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());
      expect(screen.getByText("You or the agent can change which computer it runs on.")).toBeInTheDocument();
      expect(screen.queryByText(/Only you can change which computer/i)).toBeNull();
    });
  });
});
