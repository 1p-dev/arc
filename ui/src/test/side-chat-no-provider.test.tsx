/** @vitest-environment jsdom */

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";

const state = vi.hoisted(() => {
  const gateway = {
    status: "connected",
    request: vi.fn(),
    on: () => () => {},
    onStatus: () => () => {},
  };
  return {
    gateway,
    connected: true,
    agents: [{ id: "main", model: "player-one-trial/player-one-ai" }],
  };
});

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => state.agents,
}));
vi.mock("@/hooks/use-surface", () => ({ useSurface: () => ({ mobile: false, sidekickPanel: false }) }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));

import { ChatModelProvider, useChatModel } from "@/contexts/ChatModelContext";
import { ChatModelNotices } from "@/components/chat/model-picker/ChatModelNotices";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { useModelEffortState } from "@/hooks/useModelEffortState";

const TRIAL_ROW: ModelChoice = {
  provider: "player-one-trial",
  id: "player-one-ai",
  name: "Player One AI",
  billing: "pay_per_use",
  effort: { levels: ["low", "medium", "high"], native: "high", default: "high" },
};

let latestCtx: ReturnType<typeof useChatModel> | null = null;
function Probe() {
  latestCtx = useChatModel();
  return null;
}

function Notices() {
  const modelState = useModelEffortState();
  return modelState ? <ChatModelNotices state={modelState} /> : null;
}

const trigger = () => document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!;

describe("side chat picker when the last provider disconnects", () => {
  beforeEach(() => {
    state.connected = true;
    latestCtx = null;
    markModelCatalogChanged();
    state.gateway.request.mockReset();
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") {
        if (!state.connected) {
          return { ok: true, payload: { route: { source: "none", primary: null, fallbacks: [] }, effort: [] } };
        }
        return {
          ok: true,
          payload: {
            route: { primary: { provider: "player-one-trial", model: "player-one-ai" } },
            routeDecision: {
              source: "default_list",
              label: "Default model",
              effectiveModel: { provider: "player-one-trial", model: "player-one-ai", label: "Player One AI" },
            },
            effort: [{ model: "player-one-trial/player-one-ai", level: "high", source: "catalogue" }],
          },
        };
      }
      if (method === "models.get") {
        return { ok: true, payload: { model: state.connected ? TRIAL_ROW : null } };
      }
      return { ok: true, payload: {} };
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("drops the model name, effort, route label, and price without reload or blocking send once routing returns no model", async () => {
    render(
      <ChatModelProvider agentId="main">
        <Probe />
        <ModelEffortPicker />
      </ChatModelProvider>,
    );

    await waitFor(() => {
      expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Player One AI");
    });
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");

    act(() => {
      latestCtx?.restoreRouteDecision({
        source: "default_list",
        label: "Default model",
        effectiveModel: { provider: "player-one-trial", model: "player-one-ai", label: "Player One AI" },
      });
      latestCtx?.restoreRepinNotice({
        oldModel: "anthropic/claude-haiku-5-5",
        newModel: "player-one-trial/player-one-ai",
        reason: "removed",
        at: 1_700_000_000_000,
      });
      state.connected = false;
      markModelCatalogChanged();
    });

    await waitFor(() => {
      expect(trigger().textContent).not.toContain("Player One AI");
    });
    expect(trigger().querySelector("[data-composer-effort-label]")).toBeNull();
    expect(trigger().querySelector("[data-composer-model-actor]")).toBeNull();
    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).not.toBe("Select a model");
    expect(latestCtx?.needsModelSelection).toBe(false);
  });

  it("keeps repinNotice visible when the route names no model because connected accounts are not routable", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            route: {
              source: "none",
              primary: null,
              fallbacks: [],
              dropped: [{ ref: "openai/gpt-6-luna", reason: "account_not_routable" }],
            },
            effort: [],
          },
        };
      }
      if (method === "models.get") {
        return { ok: true, payload: { model: null } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <ChatModelProvider agentId="main">
        <Probe />
        <Notices />
      </ChatModelProvider>,
    );

    await waitFor(() => {
      expect(latestCtx?.needsModelSelection).toBe(true);
    });
    expect(latestCtx?.effectiveModel).toBeNull();

    await act(async () => {
      latestCtx?.restoreRepinNotice?.({
        oldModel: "openai/gpt-6-sol",
        newModel: "openai/gpt-6-luna",
        reason: "No longer enabled",
        at: 1_700_000_000_000,
      });
    });

    await waitFor(() => {
      const notice = document.querySelector("[data-repin-notice]");
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain("No longer enabled");
    });
  });

  it("hides repinNotice once its newModel belongs to a removed free trial, while keeping a paid Player One plan notice", async () => {
    render(
      <ChatModelProvider agentId="main">
        <Probe />
        <Notices />
      </ChatModelProvider>,
    );

    await act(async () => {
      latestCtx?.restoreRepinNotice?.({
        oldModel: "anthropic/claude-haiku-5-5",
        newModel: "player-one-trial/player-one-ai",
        reason: "No longer enabled",
        at: 1_700_000_000_000,
      });
    });

    await waitFor(() => {
      const notice = document.querySelector("[data-repin-notice]");
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain("Player One AI");
    });

    act(() => {
      state.connected = false;
      markModelCatalogChanged();
    });

    await waitFor(() => {
      expect(document.querySelector("[data-repin-notice]")).toBeNull();
    });

    // If the trial account is back, the notice returns on its own without re-restoring it.
    act(() => {
      state.connected = true;
      markModelCatalogChanged();
    });

    await waitFor(() => {
      const notice = document.querySelector("[data-repin-notice]");
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain("Player One AI");
    });

    act(() => {
      state.connected = false;
      markModelCatalogChanged();
    });

    await waitFor(() => {
      expect(document.querySelector("[data-repin-notice]")).toBeNull();
    });

    // A paid Player One plan notice is untouched even when models.get returns null.
    await act(async () => {
      latestCtx?.restoreRepinNotice?.({
        oldModel: "anthropic/claude-haiku-5-5",
        newModel: "player-one-provider/player-one-ai",
        reason: "No longer enabled",
        at: 1_700_000_000_001,
      });
    });

    await waitFor(() => {
      expect(document.querySelector("[data-repin-notice]")).not.toBeNull();
    });
  });
});
