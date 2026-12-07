/** @vitest-environment jsdom */

// Under P4-2 unified routing, virtual accounts backed by CLIProxyAPI appear in the shared connected-models store under
// their real upstream services (never synthetic `cliproxy/*` router groups). Real store, gateway stubbed with real
// upstream models and `via` virtual accounts.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway, useGatewayStatus: () => ({ status: "connected" }) }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { useConnectedModels } from "@/monitors/hooks";

/** A caller as the routing editor, the cron form and the harness section are: models and providers from the store. */
function StoreFedPicker() {
  const { models, providers } = useConnectedModels();
  if (models.length === 0) return null;
  return <ModelPickerModal models={models} connectedProviders={providers} onSelect={vi.fn()} onClose={vi.fn()} />;
}

afterEach(() => {
  cleanup();
  state.gateway.request.mockReset();
  markModelCatalogChanged();
});

describe("the store-fed full-screen picker", () => {
  it("groups virtual via-router models under their real upstream services with no synthetic cliproxy/* groups", async () => {
    const models = [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic", connected: true },
      { id: "gpt-5.4", name: "GPT-5.4", provider: "openai", connected: true },
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google", connected: true },
      { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 Thinking", provider: "google-antigravity", connected: true },
      { id: "grok-4", name: "Grok 4", provider: "xai", connected: true },
    ];
    const via = {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "a1",
      label: "CLIProxyAPI",
    };
    const providers = [
      { id: "anthropic:via:cliproxy:a1", provider: "anthropic", source: "profile", type: "oauth", via },
      { id: "openai:via:cliproxy:a2", provider: "openai", source: "profile", type: "api_key", via },
      { id: "google:via:cliproxy:a3", provider: "google", source: "profile", type: "oauth", via },
      { id: "google-antigravity:via:cliproxy:a4", provider: "google-antigravity", source: "profile", type: "oauth", via },
      { id: "xai:via:cliproxy:a5", provider: "xai", source: "profile", type: "api_key", via },
    ];

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "models.list") return { ok: true, payload: { models } };
      if (method === "onboard.status") return { ok: true, payload: { providers } };
      return { ok: true, payload: {} };
    });

    render(<StoreFedPicker />);
    await waitFor(() => expect(document.querySelector('[data-model-group="google-antigravity"]')).not.toBeNull());
    const groups = [...document.querySelectorAll("[data-model-group]")].map((el) => el.getAttribute("data-model-group"));
    expect(groups).toEqual(["anthropic", "openai", "google", "google-antigravity", "xai"]);
    expect(groups.some((group) => group?.startsWith("cliproxy/"))).toBe(false);
    expect(screen.getByRole("heading", { level: 3, name: "Google Antigravity" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Claude" })).toBeInTheDocument();
  });
});
