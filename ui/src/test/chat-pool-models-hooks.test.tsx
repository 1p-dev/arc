/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "@/test/helpers/models";

const state = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const gateway = {
    status: "connected",
    request: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  return { gateway, listeners };
});

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
}));

const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));

import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";

describe("T-1207: chat picker forwards the chat's active poolId to models.list and models.get", () => {
  beforeEach(() => {
    state.gateway.request.mockReset();
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "routing.test") {
        const ctx = (params?.context ?? {}) as { agentId?: string };
        if (ctx.agentId === "agent-work") {
          return {
            ok: true,
            payload: {
              route: {
                poolId: "pool-work",
                primary: { provider: "xai", model: "grok-4.7" },
                fallbacks: [],
                source: "rule",
              },
              effort: [],
            },
          };
        }
        return {
          ok: true,
          payload: {
            route: {
              poolId: "default",
              primary: { provider: "xai", model: "grok-4.7" },
              fallbacks: [],
              source: "default",
            },
            effort: [],
          },
        };
      }
      if (method === "models.get") {
        const poolId = typeof params?.poolId === "string" ? params.poolId : undefined;
        return {
          ok: true,
          payload: {
            model: fixtureModel("xai", "grok-4.7", "Grok 4.7", {
              connected: true,
              servedBy:
                poolId === "pool-work"
                  ? { profileId: "xai:work-key", label: "xAI (Work key)", billing: "pay_per_use" }
                  : { profileId: "xai:default", label: "xAI (Personal)", billing: "in_your_plan" },
            }),
          },
        };
      }
      if (method === "models.list") {
        const poolId = typeof params?.poolId === "string" ? params.poolId : undefined;
        return {
          ok: true,
          payload: {
            models: [
              fixtureModel("xai", "grok-4.7", "Grok 4.7", {
                connected: true,
                servedBy:
                  poolId === "pool-work"
                    ? { profileId: "xai:work-key", label: "xAI (Work key)", billing: "pay_per_use" }
                    : { profileId: "xai:default", label: "xAI (Personal)", billing: "in_your_plan" },
              }),
            ],
            routers: [],
          },
        };
      }
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ provider: "xai", source: "profile", type: "api_key" }],
          },
        };
      }
      if (method === "models.purposes") {
        return { ok: true, payload: { purposes: {} } };
      }
      return { ok: true, payload: {} };
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("queries models.get and models.list with the agent's non-default poolId and displays that pool's serving account", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="agent-work">
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const getCalls = state.gateway.request.mock.calls.filter(([m]) => m === "models.get");
      expect(getCalls.some(([, p]) => (p as { poolId?: string } | undefined)?.poolId === "pool-work")).toBe(true);
    });

    const trigger = await screen.findByRole("button", { name: /grok 4\.7/i });
    fireEvent.click(trigger);

    await waitFor(() => {
      const listCalls = state.gateway.request.mock.calls.filter(([m]) => m === "models.list");
      expect(listCalls.some(([, p]) => (p as { poolId?: string } | undefined)?.poolId === "pool-work")).toBe(true);
    });

    expect(await screen.findByText("xAI (Work key)")).toBeTruthy();
    expect(screen.queryByText("xAI (Personal)")).toBeNull();
  });

  it("keeps default-pool requests and cache isolated from non-default pools", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider>
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", { name: /grok 4\.7/i });
    fireEvent.click(trigger);

    await waitFor(() => {
      const listCalls = state.gateway.request.mock.calls.filter(([m]) => m === "models.list");
      expect(listCalls.some(([, p]) => (p as { poolId?: string } | undefined)?.poolId === undefined)).toBe(true);
    });

    expect(await screen.findByText("xAI (Personal)")).toBeTruthy();
    expect(screen.queryByText("xAI (Work key)")).toBeNull();
  });
});
