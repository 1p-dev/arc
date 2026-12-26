/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPLETIONS_OWNER_WARNING } from "@/lib/apiKeyScopes";

const GATEWAY_HANDLER = "runtime/src/gateway/server-methods/api-keys.ts";
const GATEWAY_SET_OWNER_RESPOND = "respond(true, { record: updated.record }, undefined);";

const TOKEN = "ek_live_owner_test_token_1234"; // secret-scan-ok: synthetic test token

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/gateway/hooks", () => {
  const client = {
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [], accountCount: 1, readyCount: 1 }],
            defaultPoolId: "default",
            agentPools: {},
          },
        };
      }
      if (method === "models.list") return { ok: true, payload: { models: [] } };
      if (method === "apikeys.create") {
        const scopes = Array.isArray(params.scopes) ? params.scopes : ["completions"];
        const created = record({ id: "ak_created", name: String(params.name ?? "key"), scopes });
        state.keys = [created, ...state.keys];
        return { ok: true, payload: { record: created, token: TOKEN } };
      }
      if (method === "apikeys.setOwner") {
        const id = String(params.id ?? "");
        const owner = params.owner === true;
        const nextScopes = owner ? ["completions", "completions.owner"] : ["completions"];
        state.keys = state.keys.map((k) => (k.id === id ? { ...k, scopes: nextScopes } : k));
        const updated = state.keys.find((k) => k.id === id);
        return { ok: true, payload: { record: updated } };
      }
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  };
  return {
    useGateway: () => client,
    useGatewayStatus: () => ({ status: "connected" }),
  };
});

vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));

import ApiKeys from "@/pages/ApiKeys";

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_1",
    name: "My script",
    keyPrefix: TOKEN.slice(0, 12),
    scopes: ["completions"],
    createdAt: Date.now() - 60_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    storePreview: true,
    ...overrides,
  };
}

beforeEach(() => {
  state.keys = [];
  state.calls = [];
  mocks.toastError.mockClear();
  mocks.toastSuccess.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("Admin > API keys: plain API key owner switch (T-1208)", () => {
  it("defaults Owner off on creation, shows the warning text, and sends completions.owner only when turned on", async () => {
    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /new api key/i }));
    const dialog = await screen.findByRole("dialog");
    const ownerSwitch = within(dialog).getByRole("switch", { name: /^owner$/i });
    expect(ownerSwitch.getAttribute("aria-checked")).toBe("false");
    expect(within(dialog).getByText(COMPLETIONS_OWNER_WARNING)).toBeTruthy();

    // Turning it on warns inline with no extra confirmation dialog.
    fireEvent.click(ownerSwitch);
    expect(ownerSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.change(within(dialog).getByPlaceholderText(/my cli tool/i), {
      target: { value: "Owner script" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^create key$/i }));

    expect(await screen.findByDisplayValue(TOKEN)).toBeTruthy();
    expect(state.calls.find((c) => c.method === "apikeys.create")?.params).toEqual({
      name: "Owner script",
      scopes: ["completions", "completions.owner"],
    });
  });

  it("saves Owner on and off with Save changes from a live completions key's settings and updates the row label", async () => {
    state.keys = [record({ id: "ak_live", name: "My script", scopes: ["completions"] })];
    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("My script")).closest("article") as HTMLElement;
    expect(within(row).getByText("Calls models")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "Settings for My script" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(COMPLETIONS_OWNER_WARNING)).toBeTruthy();

    let ownerSwitch = within(dialog).getByRole("switch", { name: /^owner$/i });
    expect(ownerSwitch.getAttribute("aria-checked")).toBe("false");

    // Turning Owner on does not send until Save changes is pressed.
    fireEvent.click(ownerSwitch);
    expect(ownerSwitch.getAttribute("aria-checked")).toBe("true");
    expect(state.calls.filter((c) => c.method === "apikeys.setOwner")).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: /^save changes$/i }));
    await waitFor(() =>
      expect(state.calls).toContainEqual({ method: "apikeys.setOwner", params: { id: "ak_live", owner: true } }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(row).getByText("Calls models, Owner")).toBeTruthy();

    // Re-open settings and turn Owner off with Save changes.
    fireEvent.click(within(row).getByRole("button", { name: "Settings for My script" }));
    dialog = await screen.findByRole("dialog");
    ownerSwitch = within(dialog).getByRole("switch", { name: /^owner$/i });
    expect(ownerSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(ownerSwitch);
    fireEvent.click(within(dialog).getByRole("button", { name: /^save changes$/i }));
    await waitFor(() =>
      expect(state.calls).toContainEqual({ method: "apikeys.setOwner", params: { id: "ak_live", owner: false } }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(row).getByText("Calls models")).toBeTruthy();
  });

  it("does not offer Settings on revoked, expired, or non-completions service keys", async () => {
    state.keys = [
      record({ id: "ak_revoked", name: "Revoked key", scopes: ["completions"], revokedAt: Date.now() - 1_000 }),
      record({ id: "ak_expired", name: "Expired key", scopes: ["completions"], expiresAt: Date.now() - 1_000 }),
      record({ id: "ak_history", name: "History reader", scopes: ["history.read"] }),
      record({ id: "ak_phone", name: "Phone line", scopes: ["phone-line"] }),
    ];
    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Show revoked (1)" }));
    expect(screen.getByText("Revoked key")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /settings for/i })).toBeNull();
  });

  it("anchors the apikeys.setOwner contract to the runtime handler", () => {
    const path = resolve(process.cwd(), "..", GATEWAY_HANDLER);
    expect(existsSync(path)).toBe(true);
    const handler = readFileSync(path, "utf8");
    expect(handler).toContain('"apikeys.setOwner"');
    expect(handler).toContain(GATEWAY_SET_OWNER_RESPOND);
  });
});
