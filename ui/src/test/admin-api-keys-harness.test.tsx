/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNSAVED_HARNESS_KEY_WARNING } from "@/lib/harnessKeys";
import {
  harnessAgentPrompt,
  harnessConnectLines,
  harnessSetupPrompt,
  HARNESS_KEYS_PATH,
  MCP_PAGE_PATH,
} from "@/lib/harnessConnect";

/**
 * Admin > API keys > MCP (`/admin/api-keys/mcp`), the Harness access (MCP)
 * tab: seeing and revoking the keys a coding harness uses to connect to Player One
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Keys and contacts"), and making or reissuing
 * one with the same picker as the MCP page, in a dialog that then shows how to
 * connect with it. The model keys are the other tab, at the bare path.
 *
 * Driven through the real page against the runtime's real payload shapes:
 * `apikeys.create` and `apikeys.reissue` answer `{ record, token, contactId }`
 * for a harness key.
 */

const TOKEN = "ek_harness_abc123def456ghi789jklmnopqrstuvwxyz0";
const REISSUED = "ek_reissued_abc123def456ghi789jklmnopqrstuvw";

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  writeText: vi.fn(async (_text: string) => undefined),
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

// One client for the page's whole life, as the app's context gives it: a new
// object per render would refetch the key list on every render.
vi.mock("@/gateway/hooks", () => {
  const client = {
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "apikeys.create") {
        const created = record({ name: String(params.name), scopes: params.scopes ?? ["completions"] });
        return { ok: true, payload: { record: created, token: TOKEN, contactId: "contact_1" } };
      }
      if (method === "apikeys.reissue") {
        const listed = state.keys.find((key) => key.id === params.id) ?? record();
        return {
          ok: true,
          payload: { record: { ...listed, keyPrefix: REISSUED.slice(0, 12) }, token: REISSUED, contactId: "contact_1" },
        };
      }
      return { ok: true, payload: { ok: true } };
    }),
    on: () => () => undefined,
  };
  return { useGateway: () => client, useGatewayStatus: () => ({ status: "connected" }) };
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

/** Where the router is, so a tab click can be seen landing on its route. */
function PathProbe() {
  return <div data-testid="path">{useLocation().pathname}</div>;
}

/** The text of the copy block a label names (a figure holding one code block). */
function codeIn(label: string): string {
  const block = screen.getByRole("figure", { name: label });
  return block.querySelector("pre")?.textContent ?? "";
}

function renderPage(path = HARNESS_KEYS_PATH) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <ApiKeys />
      <PathProbe />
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
  fireEvent.change(await screen.findByPlaceholderText("Claude Code (laptop)"), { target: { value: name } });
}

/** What the copy button of a block puts on the clipboard. */
async function copied(label: string): Promise<string> {
  mocks.writeText.mockClear();
  fireEvent.click(screen.getByRole("button", { name: `Copy ${label}` }));
  await waitFor(() => expect(mocks.writeText).toHaveBeenCalledTimes(1));
  return mocks.writeText.mock.calls[0][0];
}

async function createInDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  await screen.findByText(/New key, filled into every setup prompt/);
}

beforeEach(() => {
  // jsdom lays nothing out: Radix Select scrolls its options into view.
  Element.prototype.scrollIntoView = vi.fn();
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
  it("lists harness keys on the MCP tab, with what they may do and when they were last used, and keeps the two kinds of key apart", async () => {
    state.keys = [
      record({ id: "ak_h1", name: "Claude Code (laptop)", scopes: ["mcp.read", "mcp.chat", "mcp.owner"], lastUsedAt: Date.now() - 120_000 }),
      record({ id: "ak_h2", name: "Codex (server)", scopes: ["mcp.memory"] }),
      record({ id: "ak_m1", name: "Partner app", scopes: ["completions"], contactId: null }),
    ];
    renderPage();
    await screen.findByText("Claude Code (laptop)");

    const section = harnessSection();
    const laptop = section.querySelector('[data-harness-key-id="ak_h1"]') as HTMLElement;
    expect(within(laptop).getByText("Claude Code (laptop)")).toBeTruthy();
    expect(laptop.textContent).toContain("Read, Chat, Owner");
    expect(laptop.textContent).toContain("last used 2m ago");
    expect(section.querySelector('[data-harness-key-id="ak_h2"]')?.textContent).toContain("never used");
    // The model key lives on the other tab.
    expect(screen.queryByText("Partner app")).toBeNull();
    expect(document.querySelector("[data-key-id]")).toBeNull();

    cleanup();
    renderPage("/admin/api-keys");
    await screen.findByText("Partner app");
    // And the LLM endpoints tab does not carry the harness keys.
    expect(document.querySelector('[data-key-id="ak_m1"]')).not.toBeNull();
    expect(document.querySelector('[data-key-id="ak_h1"]')).toBeNull();
    expect(screen.queryByText("Claude Code (laptop)")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Harness access (MCP)" })).toBeNull();
  });

  it("gives each tab its own route: LLM endpoints at the bare path, MCP at /admin/api-keys/mcp", async () => {
    renderPage("/admin/api-keys");
    expect(await screen.findByRole("heading", { name: "LLM endpoint keys" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /new api key/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /new harness key/i })).toBeNull();
    expect(screen.getByRole("button", { name: "LLM endpoints" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("button", { name: "MCP" }));
    expect(screen.getByTestId("path").textContent).toBe(HARNESS_KEYS_PATH);
    expect(await screen.findByRole("heading", { name: "Harness access (MCP)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /new harness key/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /new api key/i })).toBeNull();
    expect(screen.getByRole("button", { name: "MCP" }).getAttribute("aria-current")).toBe("page");

    fireEvent.click(screen.getByRole("button", { name: "LLM endpoints" }));
    expect(screen.getByTestId("path").textContent).toBe("/admin/api-keys");
  });

  it("points the MCP tab at the MCP page for how to connect", async () => {
    renderPage();
    const link = within(harnessSection()).getByRole("link", { name: "MCP page" });
    expect(link.getAttribute("href")).toBe(MCP_PAGE_PATH);
  });

  it("makes a harness key with the MCP page's picker: every permission on but Owner, masked once made", async () => {
    await openHarnessDialog();
    expect(screen.getByRole("dialog", { name: "Harness key" })).toBeTruthy();
    for (const name of ["Read", "Chat", "Decide", "Notify", "Memory"]) {
      expect(screen.getByRole("button", { name }).getAttribute("aria-pressed"), name).toBe("true");
    }
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    await createInDialog();

    expect(createCalls()).toEqual([
      {
        method: "apikeys.create",
        params: { name: "Claude Code (laptop)", scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify"] },
      },
    ]);
    // The key is never in a field or on screen until Show; Copy gives it in full.
    expect(screen.queryByDisplayValue(TOKEN)).toBeNull();
    expect(document.querySelector("[data-harness-key-value]")?.textContent).toBe(`${TOKEN.slice(0, 12)}••••••••`);
    fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(TOKEN));
  });

  it("offers the owner switch only with Chat, warns what it means, and sends mcp.owner", async () => {
    await openHarnessDialog();
    const owner = screen.getByRole("button", { name: "Owner" }) as HTMLButtonElement;
    expect(owner.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/Owner lets agents treat its messages as yours, owner-only tools included/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(owner.disabled).toBe(true);
    expect(screen.getByText("Owner needs Chat.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(owner.disabled).toBe(false);
    fireEvent.click(owner);
    await createInDialog();
    expect(createCalls()[0].params).toEqual({
      name: "Claude Code (laptop)",
      // In the page's order, whatever order they were switched on in.
      scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify", "mcp.memory", "mcp.owner"],
    });
  });

  it("offers 'Change a chat's model' off by default and only with Chat, and sends mcp.model once it is ticked", async () => {
    await openHarnessDialog();
    const model = screen.getByRole("button", { name: "Change a chat's model" }) as HTMLButtonElement;
    expect(model.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(model.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(model.disabled).toBe(false);
    fireEvent.click(model);
    await createInDialog();
    expect(createCalls()[0].params).toEqual({
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify", "mcp.memory", "mcp.model"],
    });
  });

  it("drops the model scope when Chat is switched off again", async () => {
    await openHarnessDialog();
    fireEvent.click(screen.getByRole("button", { name: "Change a chat's model" }));
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    await createInDialog();
    expect(createCalls()[0].params).toEqual({
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.decide", "mcp.notify", "mcp.memory"],
    });
  });

  it("drops the owner switch when Chat is switched off again", async () => {
    await openHarnessDialog();
    fireEvent.click(screen.getByRole("button", { name: "Owner" }));
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    await createInDialog();
    expect(createCalls()[0].params).toEqual({
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.decide", "mcp.notify", "mcp.memory"],
    });
  });

  it("will not create a harness key that may do nothing", async () => {
    await openHarnessDialog();
    for (const name of ["Read", "Chat", "Decide", "Notify", "Memory"]) fireEvent.click(screen.getByRole("button", { name }));
    expect((screen.getByRole("button", { name: "Create key" }) as HTMLButtonElement).disabled).toBe(true);
    expect(createCalls()).toEqual([]);
  });

  it("then shows how to connect a harness, Claude Code first, with the key in every prompt and line", async () => {
    await openHarnessDialog();
    await createInDialog();

    expect(screen.getByRole("tab", { name: "Claude Code" }).getAttribute("aria-selected")).toBe("true");
    expect(await copied("Claude Code agent prompt")).toBe(harnessAgentPrompt("claude-code", window.location.origin, TOKEN));
    // The prompt copies on a click anywhere on it, here as on the MCP page.
    mocks.writeText.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Click to copy Claude Code agent prompt" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(harnessAgentPrompt("claude-code", window.location.origin, TOKEN)));

    const lines = harnessConnectLines(window.location.origin, TOKEN);
    expect(lines.map((line) => line.harness)).toEqual([
      "Claude Code",
      "Codex",
      "Cursor",
      "VS Code",
      "Any MCP client",
      "Local-only clients",
    ]);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Do it myself" }));
    expect(await copied("Claude Code setup")).toBe(
      `claude mcp add --transport http player-one ${window.location.origin}/mcp --header "Authorization: Bearer ${TOKEN}" --scope user`,
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Cursor" }));
    expect(await copied("Cursor setup")).toBe(lines[2].line);
    // On screen the key stays masked.
    expect(codeIn("Cursor setup")).not.toContain(TOKEN);
  });

  it("gives the setup prompt with the key's name and never the key, and links to the MCP page", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await openHarnessDialog("Claude Code (laptop)");
    await createInDialog();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Do it myself" }));

    const prompt = codeIn("Setup prompt");
    expect(prompt).toBe(harnessSetupPrompt(window.location.origin, "Claude Code (laptop)"));
    expect(prompt).toContain('with the key "Claude Code (laptop)"');
    expect(prompt).not.toContain(TOKEN);

    const link = within(screen.getByRole("dialog", { name: "Harness key" })).getByRole("link", { name: "MCP page" });
    expect(link.getAttribute("href")).toBe(MCP_PAGE_PATH);
    fireEvent.click(link);
    // The key was never copied, so following the link asks first; told to go,
    // it closes the dialog and the key with it.
    expect(confirm).toHaveBeenCalledWith(UNSAVED_HARNESS_KEY_WARNING);
    await waitFor(() => expect(document.querySelector("[data-harness-key-value]")).toBeNull());
  });

  it("reissues an existing key from the same dialog, after a confirm", async () => {
    state.keys = [record({ id: "ak_h1", name: "Lost laptop", scopes: ["mcp.read", "mcp.chat"] })];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /new harness key/i }));
    fireEvent.click(screen.getByRole("combobox", { name: "Harness key" }));
    fireEvent.click(await screen.findByRole("option", { name: /Lost laptop/ }));
    expect(screen.getByRole("textbox", { name: "Paste the key" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reissue key" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reissue key" }));
    await screen.findByText(/New secret; the old one no longer works/);
    expect(state.calls).toContainEqual({ method: "apikeys.reissue", params: { id: "ak_h1" } });
    expect(createCalls()).toEqual([]);
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${REISSUED}`);
  });

  it("closing the dialog forgets the key", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await openHarnessDialog();
    await createInDialog();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Harness key" })).getByRole("button", { name: "Done" }));
    expect(confirm).toHaveBeenCalledWith(UNSAVED_HARNESS_KEY_WARNING);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Harness key" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /new harness key/i }));
    expect(await screen.findByPlaceholderText("Claude Code (laptop)")).toBeTruthy();
    expect(document.querySelector("[data-harness-key-value]")).toBeNull();
  });

  it("warns before closing on a new key that was never copied, and stays open when told to", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await openHarnessDialog();
    await createInDialog();
    const dialog = screen.getByRole("dialog", { name: "Harness key" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(confirm).toHaveBeenCalledWith(UNSAVED_HARNESS_KEY_WARNING);
    expect(screen.getByRole("dialog", { name: "Harness key" })).toBeTruthy();
    expect(document.querySelector("[data-harness-key-value]")).toBeTruthy();
  });

  it("closes without a word once the key is copied", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await openHarnessDialog();
    await createInDialog();
    fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Harness key" })).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Harness key" })).toBeNull());
    expect(confirm).not.toHaveBeenCalled();
  });

  it("does not show harness setup for a model key", async () => {
    renderPage("/admin/api-keys");
    fireEvent.click(await screen.findByRole("button", { name: /new api key/i }));
    fireEvent.change(await screen.findByPlaceholderText(/my cli tool/i), { target: { value: "Partner app" } });
    fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));
    await screen.findByDisplayValue(TOKEN);
    expect(screen.queryByRole("tab", { name: "Claude Code" })).toBeNull();
    expect(screen.queryByLabelText("Setup prompt")).toBeNull();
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
  it("bridges a local-only client with mcp-remote, and describes any other client in the common shape", () => {
    const lines = harnessConnectLines("https://player-one.example.test", "<your key>");
    expect(lines.find((line) => line.harness === "Local-only clients")?.line).toBe(
      'npx mcp-remote https://player-one.example.test/mcp --header "Authorization: Bearer <your key>"',
    );
    expect(JSON.parse(lines.find((line) => line.harness === "Any MCP client")!.line)).toEqual({
      mcpServers: {
        "player-one": { type: "http", url: "https://player-one.example.test/mcp", headers: { Authorization: "Bearer <your key>" } },
      },
    });
  });

  it("points every harness at /mcp on the origin, with the key as a bearer token", () => {
    const lines = harnessConnectLines("https://player-one.example.test/", "ek_x");
    expect(lines.find((line) => line.harness === "Codex")?.line).toBe(
      '[mcp_servers.player-one]\nurl = "https://player-one.example.test/mcp"\nhttp_headers = { Authorization = "Bearer ek_x" }',
    );
    expect(JSON.parse(lines.find((line) => line.harness === "Cursor")!.line)).toEqual({
      mcpServers: { "player-one": { url: "https://player-one.example.test/mcp", headers: { Authorization: "Bearer ek_x" } } },
    });
    expect(JSON.parse(lines.find((line) => line.harness === "VS Code")!.line)).toEqual({
      servers: {
        "player-one": { type: "http", url: "https://player-one.example.test/mcp", headers: { Authorization: "Bearer ek_x" } },
      },
    });
  });
});
