/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { harnessConnectLines } from "@/lib/harnessConnect";

/**
 * Admin > API keys > Harness access (MCP): making a key a coding harness uses
 * to connect to Easy, and seeing and revoking the ones that exist
 * (planning/easy-mcp/README.md, "Keys and contacts").
 *
 * Driven through the real page against the runtime's real payload shapes:
 * `apikeys.create` answers `{ record, token, contactId }` for a harness key.
 */

const TOKEN = "ek_harness_abc123def456ghi789";

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  writeText: vi.fn(async () => undefined),
}));

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_harness",
    name: "Claude Code (laptop)",
    keyPrefix: TOKEN.slice(0, 12),
    scopes: ["mcp.read"],
    createdAt: Date.now() - 60_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    storePreview: true,
    contactId: "contact_1",
    ...overrides,
  };
}

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "apikeys.create") {
        const created = record({ name: String(params.name), scopes: params.scopes ?? ["completions"] });
        return { ok: true, payload: { record: created, token: TOKEN, contactId: "contact_1" } };
      }
      return { ok: true, payload: { ok: true } };
    }),
    on: () => () => undefined,
  }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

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

function renderPage() {
  render(
    <MemoryRouter>
      <ApiKeys />
    </MemoryRouter>,
  );
}

function harnessSection(): HTMLElement {
  const section = screen.getByRole("heading", { name: "Harness access (MCP)" }).closest("section");
  if (!section) throw new Error("no harness section");
  return section;
}

function createCalls() {
  return state.calls.filter((call) => call.method === "apikeys.create");
}

async function openHarnessDialog(name = "Claude Code (laptop)") {
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: /new harness key/i }));
  fireEvent.change(await screen.findByPlaceholderText(/claude code \(laptop\)/i), { target: { value: name } });
}

beforeEach(() => {
  state.keys = [];
  state.calls = [];
  mocks.toastError.mockClear();
  mocks.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});

afterEach(() => {
  cleanup();
});

describe("Admin > API keys > Harness access (MCP)", () => {
  it("lists harness keys in their own section, with what they may do and when they were last used, and keeps them out of the model keys", async () => {
    state.keys = [
      record({ id: "ak_h1", name: "Claude Code (laptop)", scopes: ["mcp.read", "mcp.chat", "mcp.owner"], lastUsedAt: Date.now() - 120_000 }),
      record({ id: "ak_h2", name: "Codex (server)", scopes: ["mcp.memory"] }),
      record({ id: "ak_m1", name: "Partner app", scopes: ["completions"], contactId: null }),
    ];
    renderPage();
    await screen.findByText("Partner app");

    const section = harnessSection();
    const laptop = section.querySelector('[data-harness-key-id="ak_h1"]') as HTMLElement;
    expect(within(laptop).getByText("Claude Code (laptop)")).toBeTruthy();
    expect(laptop.textContent).toContain("Read, Chat, Owner");
    expect(laptop.textContent).toContain("last used 2m ago");
    expect(section.querySelector('[data-harness-key-id="ak_h2"]')?.textContent).toContain("never used");
    expect(within(section).queryByText("Partner app")).toBeNull();
    // The model keys' list does not carry the harness keys.
    expect(document.querySelector('[data-key-id="ak_h1"]')).toBeNull();
    expect(document.querySelector('[data-key-id="ak_m1"]')).not.toBeNull();
  });

  it("creates a harness key with Read ticked by default and the scopes the operator adds", async () => {
    await openHarnessDialog();
    expect((screen.getByRole("checkbox", { name: "Read" }) as HTMLButtonElement).dataset.state).toBe("checked");
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat" }));
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));

    await screen.findByDisplayValue(TOKEN);
    expect(createCalls()).toEqual([
      { method: "apikeys.create", params: { name: "Claude Code (laptop)", scopes: ["mcp.read", "mcp.chat"] } },
    ]);
  });

  it("offers the owner switch only with Chat, warns what it means, and sends mcp.owner", async () => {
    await openHarnessDialog();
    const owner = screen.getByRole("checkbox", { name: "Act as you" }) as HTMLButtonElement;
    expect(owner.disabled).toBe(true);
    expect(screen.getByText("Needs Chat.")).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Chat" }));
    expect(owner.disabled).toBe(false);
    expect(screen.getByText(/with your authority, owner-only tools included/i)).toBeTruthy();
    fireEvent.click(owner);
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));

    await screen.findByDisplayValue(TOKEN);
    expect(createCalls()[0].params).toEqual({
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.chat", "mcp.owner"],
    });
  });

  it("drops the owner switch when Chat is unticked again", async () => {
    await openHarnessDialog();
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Act as you" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat" }));
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));

    await screen.findByDisplayValue(TOKEN);
    expect(createCalls()[0].params).toEqual({ name: "Claude Code (laptop)", scopes: ["mcp.read"] });
  });

  it("will not create a harness key that may do nothing", async () => {
    await openHarnessDialog();
    fireEvent.click(screen.getByRole("checkbox", { name: "Read" }));
    expect((screen.getByRole("button", { name: /^create key$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(createCalls()).toEqual([]);
  });

  it("shows the key once with one line of setup per harness, the key already in each, and copies them", async () => {
    await openHarnessDialog();
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));
    await screen.findByDisplayValue(TOKEN);

    const lines = harnessConnectLines(window.location.origin, TOKEN);
    expect(lines.map((line) => line.harness)).toEqual(["Claude Code", "Codex", "Cursor", "VS Code"]);
    for (const entry of lines) {
      const field = screen.getByLabelText(`${entry.harness} setup`) as HTMLInputElement;
      expect(field.value).toBe(entry.line);
      expect(field.value).toContain(TOKEN);
    }
    expect(screen.getByLabelText("Claude Code setup")).toHaveProperty(
      "value",
      `claude mcp add --transport http easy ${window.location.origin}/mcp --header "Authorization: Bearer ${TOKEN}"`,
    );

    fireEvent.click(screen.getByTitle("Copy Cursor setup"));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(lines[2].line));
  });

  it("does not show harness setup for a model key", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /new api key/i }));
    fireEvent.change(await screen.findByPlaceholderText(/my cli tool/i), { target: { value: "Partner app" } });
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));
    await screen.findByDisplayValue(TOKEN);
    expect(screen.queryByText("Connect a harness")).toBeNull();
    expect(createCalls()[0].params).toEqual({ name: "Partner app" });
  });

  it("revokes a harness key from its row", async () => {
    state.keys = [record({ id: "ak_h1", name: "Lost laptop" })];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Revoke Lost laptop" }));
    fireEvent.click(await screen.findByRole("button", { name: /^revoke key$/i }));
    await waitFor(() =>
      expect(state.calls).toContainEqual({ method: "apikeys.revoke", params: { id: "ak_h1" } }),
    );
  });
});

describe("harnessConnectLines", () => {
  it("points every harness at /mcp on the origin, with the key as a bearer token", () => {
    const lines = harnessConnectLines("https://easy.example.test/", "ek_x");
    expect(lines.find((line) => line.harness === "Codex")?.line).toBe(
      'export EASY_TOKEN="ek_x" && codex mcp add easy --url https://easy.example.test/mcp --bearer-token-env-var EASY_TOKEN',
    );
    expect(JSON.parse(lines.find((line) => line.harness === "Cursor")!.line)).toEqual({
      mcpServers: { easy: { url: "https://easy.example.test/mcp", headers: { Authorization: "Bearer ek_x" } } },
    });
    expect(JSON.parse(lines.find((line) => line.harness === "VS Code")!.line)).toEqual({
      servers: {
        easy: { type: "http", url: "https://easy.example.test/mcp", headers: { Authorization: "Bearer ek_x" } },
      },
    });
  });
});
