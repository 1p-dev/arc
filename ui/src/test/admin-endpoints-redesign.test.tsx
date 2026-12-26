/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderSearchProvider } from "@/contexts/HeaderSearchContext";

/**
 * LLM Endpoints and API keys, redesigned on 2026-11-15 with the UI dev-skills.
 * The rules a look cannot carry on its own: LLM Endpoints is one list, so its
 * count is in its title; an endpoint says when it cannot serve and why, at
 * the level the reason lives (turned off, or no connected account, whose fix
 * is Accounts, not a key); a quickstart opens in place; and on API keys the
 * header's filter narrows each list, says when nothing matches, and a key
 * says what it may do in words, never the runtime's scope names.
 */
const state = vi.hoisted(() => {
  const endpoint = (patch: Record<string, unknown>) => ({
    wire: "anthropic",
    translate: false,
    scope: "completions",
    enabled: true,
    modelCount: 9,
    ...patch,
  });
  const key = (patch: Record<string, unknown>) => ({
    keyPrefix: "ek_abcdefghi",
    scopes: ["completions"],
    createdAt: Date.now() - 86_400_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    contactId: null,
    ...patch,
  });
  return {
    endpoints: [
      endpoint({ id: "openai", label: "OpenAI-compatible", wire: "openai", translate: true, basePath: "/proxy/openai/v1", completionsPath: "/proxy/openai/v1/chat/completions", modelsPath: "/proxy/openai/v1/models", modelCount: 48 }),
      endpoint({ id: "anthropic", label: "Anthropic-compatible (Claude models)", basePath: "/proxy/anthropic", messagesPath: "/proxy/anthropic/v1/messages", modelsPath: "/proxy/anthropic/v1/models", modelCount: 0 }),
      endpoint({ id: "anthropic-any", label: "Anthropic-compatible (any model)", translate: true, basePath: "/proxy/anthropic-any", messagesPath: "/proxy/anthropic-any/v1/messages", modelsPath: "/proxy/anthropic-any/v1/models", enabled: false }),
    ],
    keys: [
      key({ id: "ak_partner", name: "Partner app", keyPrefix: "ek_partnerxx", useCount: 1284 }),
      key({ id: "ak_reader", name: "History reader", keyPrefix: "ek_readerxxx", scopes: ["history.read"] }),
      key({ id: "ak_old", name: "Old script", keyPrefix: "ek_oldxxxxxx", revokedAt: Date.now() - 1000 }),
      key({ id: "ak_cc", name: "Claude Code (laptop)", keyPrefix: "ek_ccxxxxxxx", scopes: ["mcp.read", "mcp.chat"], contactId: "c1" }),
    ],
  };
});

vi.mock("@/gateway/hooks", () => {
  const gateway = {
    httpBaseUrl: "https://mai.example.test",
    request: async (method: string) => {
      if (method === "endpoints.list") return { ok: true, payload: { endpoints: state.endpoints } };
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      return { ok: true, payload: {} };
    },
    on: () => () => undefined,
  };
  return {
    useGateway: () => gateway,
    useGatewayStatus: () => ({ status: "connected" }),
  };
});

vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import ApiKeys from "@/pages/ApiKeys";
import Endpoints from "@/pages/Endpoints";

function renderAt(path: string, page: ReactElement) {
  return render(
    <HeaderSearchProvider>
      <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>
    </HeaderSearchProvider>,
  );
}

function endpointRow(id: string): HTMLElement {
  const row = document.querySelector(`[data-endpoint-id="${id}"]`);
  if (!row) throw new Error(`no row for ${id}`);
  return row as HTMLElement;
}

describe("LLM Endpoints", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("carries its count in its title, as a page that is one list does", async () => {
    renderAt("/admin/endpoints", <Endpoints />);
    expect(await screen.findByRole("heading", { level: 1, name: "LLM Endpoints (3)" })).toBeTruthy();
  });

  it("says why an endpoint cannot serve: turned off, or no account, whose fix is Accounts", async () => {
    renderAt("/admin/endpoints", <Endpoints />);
    await screen.findByText("Anthropic-compatible (any model)");
    expect(within(endpointRow("anthropic-any")).getByText("Off")).toBeTruthy();
    const noModels = within(endpointRow("anthropic"));
    expect(noModels.getByText("No models")).toBeTruthy();
    expect(noModels.getByRole("link", { name: "Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    expect(within(endpointRow("openai")).getByText("48 models")).toBeTruthy();
  });

  it("opens a quickstart in place, with the base URL filled in", async () => {
    renderAt("/admin/endpoints", <Endpoints />);
    await screen.findByText("OpenAI-compatible");
    const row = within(endpointRow("openai"));
    const toggle = row.getByRole("button", { name: "Quickstart" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const agents = row.getByRole("figure", { name: "Coding agents" });
    expect(agents.textContent).toContain('OPENAI_BASE_URL="https://mai.example.test/proxy/openai/v1"');
    expect(row.getByRole("button", { name: "Copy the base URL" })).toBeTruthy();
  });
});

describe("API keys", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("says what a model key may do in words, not the runtime's scope names", async () => {
    renderAt("/admin/api-keys", <ApiKeys />);
    const partner = (await screen.findByText("Partner app")).closest("[data-key-id]") as HTMLElement;
    expect(partner.textContent).toContain("Calls models");
    expect(partner.textContent).not.toContain("completions");
    expect(partner.textContent).toContain("1,284 requests");
    const reader = screen.getByText("History reader").closest("[data-key-id]") as HTMLElement;
    expect(reader.textContent).toContain("Reads chat history");
  });

  it("offers Revoke on every key still working, and none on a revoked one", async () => {
    renderAt("/admin/api-keys", <ApiKeys />);
    await screen.findByText("Partner app");
    expect(screen.getByRole("button", { name: "Revoke Partner app" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show revoked (1)" }));
    const old = screen.getByText("Old script").closest("[data-key-id]") as HTMLElement;
    expect(within(old).getByText("Revoked")).toBeTruthy();
    expect(within(old).queryByRole("button")).toBeNull();
  });

  it("narrows each list with the header's filter, and says when nothing matches", async () => {
    renderAt("/admin/api-keys", <ApiKeys />);
    await screen.findByText("Partner app");
    const filter = screen.getByRole("textbox", { name: "Search API keys..." });
    fireEvent.change(filter, { target: { value: "reader" } });
    expect(screen.queryByText("Partner app")).toBeNull();
    expect(screen.getByText("History reader")).toBeTruthy();
    expect(screen.getByTestId("model-keys-header").textContent).toContain("1 of 2 keys");
    fireEvent.change(filter, { target: { value: "nothing like this" } });
    expect(screen.getByText("No keys match “nothing like this”")).toBeTruthy();
  });

  it("filters the MCP tab's harness keys the same way", async () => {
    renderAt("/admin/api-keys/mcp", <ApiKeys />);
    await screen.findByText("Claude Code (laptop)");
    fireEvent.change(screen.getByRole("textbox", { name: "Search API keys..." }), { target: { value: "laptop" } });
    expect(screen.getByText("Claude Code (laptop)")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Search API keys..." }), { target: { value: "codex" } });
    expect(screen.queryByText("Claude Code (laptop)")).toBeNull();
    expect(screen.getByText("No keys match “codex”")).toBeTruthy();
  });

  it("keeps the section create buttons compact and outline on both tabs", async () => {
    const first = renderAt("/admin/api-keys", <ApiKeys />);
    await screen.findByText("Partner app");
    const llmHeader = screen.getByTestId("model-keys-header");
    const llmButton = within(llmHeader).getByRole("button", { name: "New API key" });
    expect(llmButton.className).toContain("h-8");
    expect(llmButton.className).toContain("text-xs");
    expect(llmButton.className).not.toContain("bg-primary");
    expect(llmButton.className).not.toContain("sm:h-8");
    first.unmount();

    renderAt("/admin/api-keys/mcp", <ApiKeys />);
    await screen.findByText("Claude Code (laptop)");
    const mcpHeader = screen.getByTestId("harness-keys-header");
    const mcpButton = within(mcpHeader).getByRole("button", { name: "New harness key" });
    expect(mcpButton.className).toContain("h-8");
    expect(mcpButton.className).toContain("text-xs");
    expect(mcpButton.className).not.toContain("bg-primary");
    expect(mcpButton.className).not.toContain("sm:h-8");
  });
});
