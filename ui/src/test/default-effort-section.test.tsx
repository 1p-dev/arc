/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";

vi.stubGlobal(
  "ResizeObserver",
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  request: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

const gateway = {
  status: "connected" as const,
  error: null,
  request: state.request,
  on: vi.fn((event: string, listener: (payload: unknown) => void) => {
    const listeners = state.listeners.get(event) ?? new Set();
    listeners.add(listener);
    state.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }),
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import { DefaultEffortCard } from "@/components/settings/DefaultEffortSection";

const models: ModelChoice[] = [
  {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    provider: "anthropic",
    effort: {
      levels: ["low", "medium", "high", "max"],
      native: "high",
      default: "high",
    },
  },
  {
    id: "claude-sonnet-4-7",
    name: "Claude Sonnet 4.7",
    provider: "anthropic",
    recommended: true,
    effort: {
      levels: ["low", "medium", "high"],
      native: "medium",
      default: "medium",
    },
  },
  {
    id: "gpt-5.5",
    name: "gpt-5.5",
    provider: "openai-codex",
    recommended: true,
    effort: {
      levels: ["minimal", "low", "medium", "high", "xhigh"],
      native: "medium",
      default: "high",
    },
  },
];

beforeEach(() => {
  state.listeners.clear();
  gateway.on.mockClear();
  state.config = {
    hash: "effort-config-hash",
    config: { agents: { defaults: {} } },
  };
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "config.get") return { ok: true, payload: state.config };
    if (method === "config.patch") return { ok: true, payload: { ok: true } };
    return { ok: false, error: { message: `Unexpected method: ${method}` } };
  });
});

afterEach(() => cleanup());

describe("DefaultEffortCard", () => {
  it("offers a searchable, provider-grouped picker with recommended models first", async () => {
    render(<DefaultEffortCard connectedModels={models} />);

    fireEvent.click(await screen.findByRole("button", { name: "Model-specific default" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose a model for an effort override" }));

    expect(await screen.findByRole("textbox", { name: "Search connected models" })).toBeVisible();
    expect(screen.getByText("Claude")).toBeInTheDocument();
    expect(screen.getByText("ChatGPT")).toBeInTheDocument();
    expect(screen.getAllByText("Recommended")).toHaveLength(2);
    expect(screen.getByText("anthropic/claude-sonnet-4-7")).toBeInTheDocument();
    expect(screen.getAllByText("Default High").length).toBeGreaterThan(0);

    const claudeButtons = screen.getAllByRole("button", { name: /^Select Claude/ });
    expect(claudeButtons[0]).toHaveAccessibleName(
      "Select Claude Sonnet 4.7 (anthropic/claude-sonnet-4-7)",
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Search connected models" }), {
      target: { value: "opus" },
    });
    expect(screen.getByRole("button", { name: /Select Claude Opus/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select Claude Sonnet/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Select Claude Opus/ }));
    const picker = screen.getByRole("button", { name: "Choose a model for an effort override" });
    expect(within(picker).getByText("Claude Opus 4.8")).toBeInTheDocument();
    expect(within(picker).getByText("anthropic/claude-opus-4-8")).toBeInTheDocument();
    // The level is the chat picker's effort control, not a dropdown.
    expect(screen.queryByRole("combobox", { name: "Effort level for the new model override" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Effort for Claude Opus 4.8: Default" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Effort for Claude Opus 4.8" })).getAllByRole("radio")[0]);
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ agents: { defaults: { models: { "anthropic/claude-opus-4-8": { params: { thinking: "low" } } } } } }),
        acknowledged_skills_loaded: true,
        baseHash: "effort-config-hash",
      }),
    );
  });

  it("shows a model's override on the effort button, with only the model's levels, and writes the one chosen", async () => {
    state.config = {
      hash: "effort-config-hash",
      config: { agents: { defaults: { models: { "anthropic/claude-sonnet-4-7": { params: { thinking: "high" } } } } } },
    };
    render(<DefaultEffortCard connectedModels={models} />);

    expect(screen.queryByRole("combobox", { name: /Effort default for/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Effort for Claude Sonnet 4.7: High" }));
    const levels = within(screen.getByRole("radiogroup", { name: "Effort for Claude Sonnet 4.7" })).getAllByRole("radio");
    expect(levels.map((radio) => radio.getAttribute("aria-label")?.split(" (")[0])).toEqual(["Low", "Medium", "High"]);
    fireEvent.click(levels[1]);
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ agents: { defaults: { models: { "anthropic/claude-sonnet-4-7": { params: { thinking: "medium" } } } } } }),
        acknowledged_skills_loaded: true,
        baseHash: "effort-config-hash",
      }),
    );
  });

  it("Use the default takes the model's override away", async () => {
    state.config = {
      hash: "effort-config-hash",
      config: { agents: { defaults: { models: { "anthropic/claude-sonnet-4-7": { params: { thinking: "high" } } } } } },
    };
    render(<DefaultEffortCard connectedModels={models} />);
    fireEvent.click(await screen.findByRole("button", { name: "Effort for Claude Sonnet 4.7: High" }));
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ agents: { defaults: { models: { "anthropic/claude-sonnet-4-7": { params: { thinking: null } } } } } }),
        acknowledged_skills_loaded: true,
        baseHash: "effort-config-hash",
      }),
    );
  });

  it("removes a per-model override immediately with a scoped hashed patch", async () => {
    state.config = {
      hash: "effort-config-hash",
      config: {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-4-8": { params: { thinking: "max" } },
            },
          },
        },
      },
    };
    render(<DefaultEffortCard connectedModels={models} />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove the effort override for anthropic/claude-opus-4-8",
      }),
    );

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({
          agents: {
            defaults: {
              models: {
                "anthropic/claude-opus-4-8": { params: { thinking: null } },
              },
            },
          },
        }),
        acknowledged_skills_loaded: true,
        baseHash: "effort-config-hash",
      });
    });
    expect(
      screen.queryByRole("button", {
        name: "Remove the effort override for anthropic/claude-opus-4-8",
      }),
    ).not.toBeInTheDocument();
  });
});
