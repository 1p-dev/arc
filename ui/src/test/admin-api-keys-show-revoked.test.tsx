/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > API keys keeps revoked keys behind "Show revoked", the last row of each list: out of the way and out of the
 * count, but still on record and still found by the filter.
 */

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  search: "",
}));

vi.mock("@/gateway/hooks", () => {
  const client = {
    request: async (method: string) =>
      method === "apikeys.list" ? { ok: true, payload: { keys: state.keys } } : { ok: true, payload: {} },
    on: () => () => undefined,
  };
  return { useGateway: () => client, useGatewayStatus: () => ({ status: "connected" }) };
});
vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));
vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: state.search, setQuery: () => undefined }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import ApiKeys from "@/pages/ApiKeys";

const HOUR = 3_600_000;

function key(id: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    name,
    keyPrefix: `ek_${id}`,
    scopes: ["completions"],
    createdAt: Date.now() - 48 * HOUR,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    contactId: null,
    ...patch,
  };
}

const revoked = { revokedAt: Date.now() - HOUR };
const harness = { scopes: ["mcp.read"], contactId: "contact_1" };

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <ApiKeys />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.search = "";
  state.keys = [
    key("live", "Website chat"),
    key("expired", "Old till app", { expiresAt: Date.now() - HOUR }),
    key("gone1", "First website key", revoked),
    key("gone2", "Test key", revoked),
    key("laptop", "Laptop", harness),
    key("lost", "Lost laptop", { ...harness, ...revoked }),
  ];
});

afterEach(cleanup);

describe("revoked keys on the API keys page", () => {
  it("waits behind Show revoked, out of the count, while an expired key stays in the list", async () => {
    renderAt("/admin/api-keys");
    const toggle = await screen.findByRole("button", { name: "Show revoked (2)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Website chat")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke Old till app" })).toBeTruthy();
    expect(screen.queryByText("Test key")).toBeNull();
    expect(screen.getByTestId("model-keys-header").textContent).toContain("2 keys");

    fireEvent.click(toggle);
    expect(screen.getByText("Test key")).toBeTruthy();
    expect(screen.getByText("First website key")).toBeTruthy();
    expect(screen.getAllByText("Revoked")).toHaveLength(2);

    const hide = screen.getByRole("button", { name: "Hide revoked (2)" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(hide);
    expect(screen.queryByText("Test key")).toBeNull();
  });

  it("does the same for harness keys on the MCP tab", async () => {
    renderAt("/admin/api-keys/mcp");
    const toggle = await screen.findByRole("button", { name: "Show revoked (1)" });
    expect(screen.getByText("Laptop")).toBeTruthy();
    expect(screen.queryByText("Lost laptop")).toBeNull();
    expect(screen.getByTestId("harness-keys-header").textContent).toContain("1 key");
    fireEvent.click(toggle);
    expect(screen.getByText("Lost laptop")).toBeTruthy();
  });

  it("says how many revoked keys a filter finds, and never that nothing matches", async () => {
    state.search = "test key";
    renderAt("/admin/api-keys");
    const toggle = await screen.findByRole("button", { name: "Show revoked (1)" });
    expect(screen.queryByText(/No keys match/)).toBeNull();
    expect(screen.getByTestId("model-keys-header").textContent).toContain("0 of 2 keys");
    fireEvent.click(toggle);
    expect(screen.getByText("Test key")).toBeTruthy();
    expect(screen.queryByText("First website key")).toBeNull();
  });

  it("keeps a list whose keys are all revoked from reading as empty", async () => {
    state.keys = [key("gone1", "First website key", revoked)];
    renderAt("/admin/api-keys");
    expect(await screen.findByRole("button", { name: "Show revoked (1)" })).toBeTruthy();
    expect(screen.queryByText("No API keys yet")).toBeNull();
  });

  it("has no Show revoked when no key is revoked", async () => {
    state.keys = [key("live", "Website chat")];
    renderAt("/admin/api-keys");
    await screen.findByText("Website chat");
    expect(screen.queryByRole("button", { name: /revoked/i })).toBeNull();
  });
});
