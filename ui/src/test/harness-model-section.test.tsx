/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, Fragment, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settings > Model on a harness agent's page (design `agents-ui`, step 5): its
 * routing profile, the default model and the models its chats may use. The
 * models come from `agent.harness.get`'s `choices.models`, what Arc offers it,
 * so a picker here lists only that. Every harness runs through Arc (lane W).
 */

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/monitors/instances", () => ({ agentsMonitor: { refresh: vi.fn() } }));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({
    models: [
      { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" },
      { id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic" },
    ],
    allModels: [],
    providers: [],
    loading: false,
    error: null,
  }),
}));
// The picker's own rows are its business; this stands in for it and lists what it was given.
vi.mock("@/components/ModelPickerModal", () => ({
  ModelPickerModal: ({
    models,
    currentModel,
    onSelect,
    onClear,
    onClose,
  }: {
    models: Array<{ id: string; name: string; provider: string }>;
    currentModel?: string;
    onSelect: (ref: string) => void;
    onClear?: () => void;
    onClose: () => void;
  }) =>
    createElement(
      "div",
      { role: "dialog", "aria-label": "Pick a model" },
      models.map((model) =>
        createElement("button", { key: model.id, type: "button", onClick: () => onSelect(`${model.provider}/${model.id}`) }, model.name),
      ),
      currentModel ? createElement("button", { type: "button", onClick: onClear }, "Use Automatic") : null,
      createElement("button", { type: "button", onClick: onClose }, "Close picker"),
    ),
}));

// The popup select is Radix's business; a native one stands in so the levels can be driven.
vi.mock("@/components/ui/select", () => ({
  Select: ({ name, value, onValueChange, disabled, children }: { name?: string; value: string; onValueChange: (value: string) => void; disabled?: boolean; children: ReactNode }) =>
    createElement("select", { "aria-label": name === "routing-profile" ? "Routing profile" : "Default effort", value, disabled, onChange: (event: { target: { value: string } }) => onValueChange(event.target.value) }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  SelectItem: ({ value, disabled, children }: { value: string; disabled?: boolean; children: ReactNode }) =>
    createElement("option", { value, disabled }, children),
}));

import { GatewayContext } from "@/gateway/store";
import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessModelSection } from "@/pages/agents/harness/HarnessModelSection";

const HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null,
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
  routingProfile: null,
  builtInRoutingProfile: "claude-code",
};

const OPUS = "anthropic/claude-opus-5";
const SONNET = "anthropic/claude-sonnet-5";

const CHOICES = {
  harnesses: ["claude"],
  readOnly: { claude: true },
  mcpServers: [],
  machines: [],
  models: {
    models: [OPUS, SONNET],
    automatic: SONNET,
    // Opus takes two levels and Sonnet none.
    efforts: { [OPUS]: ["low", "high"], [SONNET]: [] },
    // Automatic runs on Sonnet.
    automaticEfforts: ["low", "medium"],
  },
  routingProfiles: [
    { id: "claude-code", label: "Claude Code", harness: "claude", models: [OPUS] },
    { id: "codex", label: "Codex", harness: "codex", models: ["openai-codex/gpt-6.2-sol"] },
    { id: "gpt-coding", label: "GPT for code", models: ["openai-codex/gpt-6.2-sol", SONNET] },
  ],
};

function renderSection(options: { harness?: Partial<AgentHarness>; choices?: Record<string, unknown>; get?: unknown; set?: unknown } = {}) {
  const request = vi.fn(async (method: string, _params?: unknown) =>
    method === "agent.harness.get"
      ? (options.get ?? { ok: true, payload: { choices: { ...CHOICES, ...options.choices } } })
      : (options.set ?? { ok: true, payload: { agentId: "robin", changed: [] } }),
  );
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ request, status: "disconnected", error: null, on: () => () => {}, onStatus: () => () => {} } as never}>
        <HarnessModelSection agentId="robin" harness={{ ...HARNESS, ...options.harness }} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

const defaultButton = () => screen.getByRole("button", { name: /^Default model:/ });
const pickerChoices = () =>
  within(screen.getByRole("dialog", { name: "Pick a model" }))
    .getAllByRole("button")
    .map((button) => button.textContent)
    .filter((name) => name !== "Use Automatic" && name !== "Close picker");
const lastSet = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === "agent.harness.set").at(-1)?.[1];

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Settings > Model on a harness agent", () => {
  it("shows its harness's own routing profile, the default as Automatic with what that means now, and any model Arc offers", async () => {
    renderSection();

    expect(screen.getByRole("region", { name: "Model" })).toBeInTheDocument();
    // No account to choose: every harness runs through Arc, on its harness's own list.
    expect(screen.queryByRole("group", { name: "Account" })).toBeNull();
    const profile = await screen.findByRole("combobox", { name: "Routing profile" });
    await waitFor(() => expect(profile).toHaveValue("claude-code"));
    expect(within(profile).getByRole("option", { name: "Claude Code (its harness's own)" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Manage profiles" }).getAttribute("href")).toBe("/admin/routing/profiles");
    expect(defaultButton()).toHaveTextContent("Automatic");
    expect(await screen.findByText("Automatic now means Claude Sonnet 5")).toBeInTheDocument();
    expect(await screen.findByText("Any model Arc offers it: 2 models.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    // None chosen means any, so the header counts what is offered and never says "0 models it may use" (seen on a dev instance).
    const count = document.querySelector("[data-section-count]");
    expect(count).toHaveTextContent("2 models offered");
    expect(count).not.toHaveTextContent("0 models it may use");
  });

  // Lane W, 22 Nov 2026: a harness agent runs on a routing profile; its harness's own is stored as none.
  it("sends another routing profile, says it restarts its open sessions, and its harness's own as none", async () => {
    const request = renderSection();
    const profile = await screen.findByRole("combobox", { name: "Routing profile" });
    await waitFor(() => expect(profile).toHaveValue("claude-code"));
    fireEvent.change(profile, { target: { value: "gpt-coding" } });
    expect(screen.getByText(/Runs on .*then 1 more\./u)).toBeInTheDocument();
    expect(screen.getByText("Saving restarts its open sessions at their next message.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { routingProfile: "gpt-coding" } }));
  });

  it("sends none for its harness's own profile, from another", async () => {
    const request = renderSection({ harness: { routingProfile: "gpt-coding" } });
    const profile = await screen.findByRole("combobox", { name: "Routing profile" });
    await waitFor(() => expect(profile).toHaveValue("gpt-coding"));
    fireEvent.change(profile, { target: { value: "claude-code" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { routingProfile: null } }));
  });

  it("counts the models chosen once some are", async () => {
    renderSection({ harness: { models: [OPUS] } });

    await waitFor(() => expect(document.querySelector("[data-section-count]")).toHaveTextContent("1 model it may use"));
  });

  it("lists only the models Arc offers in the default picker", async () => {
    renderSection();
    await screen.findByText("Any model Arc offers it: 2 models.");

    fireEvent.click(defaultButton());
    expect(pickerChoices()).toEqual(["Claude Opus 5", "Claude Sonnet 5"]);
  });

  it("sends only what changed, and says nothing about restarts for a default model", async () => {
    const request = renderSection();
    await screen.findByText("Any model Arc offers it: 2 models.");

    fireEvent.click(defaultButton());
    fireEvent.click(screen.getByRole("button", { name: "Claude Opus 5" }));
    expect(defaultButton()).toHaveTextContent("Claude Opus 5");
    expect(screen.queryByText("Saving restarts its open sessions at their next message.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { model: OPUS } }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
  });

  it("clears the default with null, which means Automatic", async () => {
    const request = renderSection({ harness: { model: OPUS } });
    await screen.findByText("Any model Arc offers it: 2 models.");
    expect(defaultButton()).toHaveTextContent("Claude Opus 5");

    fireEvent.click(defaultButton());
    fireEvent.click(screen.getByRole("button", { name: "Use Automatic" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { model: null } }));
  });

  it("adds and removes the models its chats may use, offering none twice", async () => {
    const request = renderSection({ harness: { models: [OPUS] } });
    await screen.findByText("Claude Opus 5", { selector: "li *" });

    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    // Opus is already chosen: only the one left is offered.
    expect(pickerChoices()).toEqual(["Claude Sonnet 5"]);
    fireEvent.click(screen.getByRole("button", { name: "Claude Sonnet 5" }));
    const list = screen.getByRole("list", { name: "Models its chats may use" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);

    fireEvent.click(within(list).getByRole("button", { name: "Remove Claude Opus 5" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { models: [SONNET] } }));
  });

  it("says a removal restarts its open sessions, beside Apply", async () => {
    renderSection({ harness: { models: [OPUS, SONNET] } });
    await screen.findByText("Claude Opus 5", { selector: "li *" });

    fireEvent.click(screen.getByRole("button", { name: "Remove Claude Opus 5" }));
    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent("Saving restarts its open sessions at their next message.");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("greys a model Arc does not offer, with the reason, and does not drop it", async () => {
    renderSection({ harness: { model: "anthropic/claude-gone", models: ["anthropic/claude-gone", SONNET] } });
    // The list is marked once the account's list has arrived.
    await waitFor(() => expect(document.querySelector('[data-not-offered="true"]')).not.toBeNull());

    const rows = await screen.findAllByRole("listitem");
    const gone = rows.find((row) => row.getAttribute("data-not-offered") === "true");
    expect(gone).toBeDefined();
    expect(gone).toHaveTextContent("Arc does not offer it to Claude Code.");
    expect(within(gone as HTMLElement).getByRole("button", { name: /^Remove / })).toBeInTheDocument();
    // The one it still offers is not marked.
    expect(rows.filter((row) => row.getAttribute("data-not-offered") === "true")).toHaveLength(1);
    // And the default says so too, and offers the way out.
    expect(document.querySelector('[data-not-offered="default"]')).toHaveTextContent("Choose another model, or Automatic.");
  });

  it("names a model by its id when the catalogue lacks it, and does not break on a ref with no provider", async () => {
    renderSection({ harness: { models: ["somewhere/new-model-3", "bare"] } });

    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/new model 3/i);
  });

  it("keeps the draft and says the runtime's refusal when a change is refused", async () => {
    const request = renderSection({
      set: { ok: false, payload: { error: "harness_model_not_offered", message: "Claude Code is not offered that. Nothing was changed." } },
    });
    await screen.findByText("Any model Arc offers it: 2 models.");
    fireEvent.click(defaultButton());
    fireEvent.click(screen.getByRole("button", { name: "Claude Opus 5" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Claude Code is not offered that. Nothing was changed."));
    expect(request).toHaveBeenCalledWith("agent.harness.set", expect.anything());
    expect(defaultButton()).toHaveTextContent("Claude Opus 5");
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("offers no model to choose when Arc's list cannot be read, and says so", async () => {
    renderSection({ get: { ok: false, payload: { message: "no" } } });

    expect(await screen.findByRole("status")).toHaveTextContent("could not be read");
    expect(defaultButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add model" })).toBeDisabled();
  });
});

describe("the default effort, beside the default model", () => {
  const effortSelect = () => screen.getByRole("combobox", { name: "Default effort" });
  const optionNames = () => within(effortSelect()).getAllByRole("option").map((option) => option.textContent);

  it("offers the levels Automatic's model takes, with Automatic first, and sends only the level chosen", async () => {
    const request = renderSection();

    await waitFor(() => expect(effortSelect()).toBeInTheDocument());
    expect(optionNames()).toEqual(["Automatic", "Low", "Medium"]);
    expect(effortSelect()).toHaveValue("__automatic__");
    fireEvent.change(effortSelect(), { target: { value: "medium" } });
    // Effort is no restart: it starts the chats that follow.
    expect(screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]")).not.toHaveTextContent("restarts");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { effort: "medium" } }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
  });

  it("follows the default model: the levels that model takes, and none at all for a model that takes none", async () => {
    renderSection({ harness: { model: OPUS } });

    await waitFor(() => expect(optionNames()).toEqual(["Automatic", "Low", "High"]));
    fireEvent.click(defaultButton());
    fireEvent.click(screen.getByRole("button", { name: "Claude Sonnet 5" }));

    // Sonnet takes no effort, so there is no control for it.
    expect(screen.queryByRole("combobox", { name: "Default effort" })).toBeNull();
  });

  it("clears the default with null", async () => {
    const request = renderSection({ harness: { effort: "low" } });
    await waitFor(() => expect(effortSelect()).toHaveValue("low"));

    fireEvent.change(effortSelect(), { target: { value: "__automatic__" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { effort: null } }));
  });

  it("shows no control where the harness takes no effort, whatever else the section holds", async () => {
    renderSection({
      choices: { models: { models: [OPUS, SONNET], automatic: SONNET } },
    });

    await screen.findByText("Any model Arc offers it: 2 models.");
    expect(screen.queryByRole("combobox", { name: "Default effort" })).toBeNull();
    expect(document.querySelector("[data-harness-effort]")).toBeNull();
  });

  it("keeps a saved level its model no longer takes, marked, so the draft says what it holds", async () => {
    renderSection({ harness: { effort: "max" } });

    await waitFor(() => expect(optionNames()).toContain("Max (not offered here)"));
    const stale = within(effortSelect()).getByRole("option", { name: "Max (not offered here)" });
    expect(stale).toBeDisabled();
    expect(effortSelect()).toHaveValue("max");
  });

  it("says a saved level is not taken where the model takes none, and can clear it", async () => {
    const request = renderSection({ harness: { model: SONNET, effort: "high" } });

    const line = await waitFor(() => {
      const found = document.querySelector('[data-harness-effort="stale"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(line).toHaveTextContent("High is saved, but Claude Sonnet 5 takes no effort setting here");
    fireEvent.click(within(line).getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { effort: null } }));
  });

  it("sends the level with the model it was chosen for, and nothing else that did not change", async () => {
    const request = renderSection();
    await waitFor(() => expect(effortSelect()).toBeInTheDocument());

    fireEvent.click(defaultButton());
    fireEvent.click(screen.getByRole("button", { name: "Claude Opus 5" }));
    await waitFor(() => expect(optionNames()).toEqual(["Automatic", "Low", "High"]));
    fireEvent.change(effortSelect(), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { model: OPUS, effort: "high" } }));
  });

  it("keeps the draft and says the runtime's refusal, which lists the levels its harness takes", async () => {
    renderSection({
      set: { ok: false, payload: { error: "invalid_harness", message: "harness.effort is one of the levels Claude Code takes: low, medium, high, xhigh, max." } },
    });
    await waitFor(() => expect(effortSelect()).toBeInTheDocument());

    fireEvent.change(effortSelect(), { target: { value: "low" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringContaining("low, medium, high, xhigh, max")));
    expect(effortSelect()).toHaveValue("low");
  });
});

describe("Settings > Model on an agent whose harness has its own sign-in", () => {
  // T-8a41d2c6e07b: Antigravity CLI runs on its own Google sign-in, so the runtime lists no profile for it, and the page
  // said its built-in one was "antigravity (no longer there)".
  it("offers an agent on its own sign-in no routing profile, and never says its harness's own is gone", async () => {
    renderSection({
      harness: {
        id: "antigravity",
        displayName: "Antigravity CLI",
        machine: "workstation-1 (2)",
        builtInRoutingProfile: "antigravity",
        ownSignIn: true,
      },
      choices: { harnesses: ["antigravity"], readOnly: { antigravity: false } },
    });

    expect(
      await screen.findByText(/None: Antigravity CLI runs on the sign-in made on workstation-1 \(2\), so Arc routes none of its models\./u),
    ).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Routing profile" })).toBeNull();
    expect(screen.queryByText(/no longer there/u)).toBeNull();
  });

  it("still says a profile the list no longer has is gone, for a harness that runs through Arc", async () => {
    renderSection({ harness: { routingProfile: "removed-list" } });

    const profile = await screen.findByRole("combobox", { name: "Routing profile" });
    expect(await within(profile).findByRole("option", { name: "removed-list (no longer there)" })).toBeInTheDocument();
  });
});
