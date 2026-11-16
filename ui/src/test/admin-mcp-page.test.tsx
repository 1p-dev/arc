/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { searchAdminPages } from "@/lib/admin-search";
import {
  DEFAULT_HARNESS,
  harnessAddByHand,
  harnessAgentPrompt,
  HARNESSES,
  harnessSetupPrompt,
  harnessStdioConfig,
  HARNESS_KEY_PLACEHOLDER,
  HARNESS_KEYS_PATH,
  HARNESS_WATCH_PROMPT,
  MCP_PAGE_PATH,
} from "@/lib/harnessConnect";
import { UNSAVED_HARNESS_KEY_WARNING } from "@/lib/harnessKeys";
import { HARNESS_SKILL_TEXT, HARNESS_SKILL_VERSION, readHarnessSkillVersion } from "@/lib/harnessSkill";
import { MCP_SETUP_TOOL, MCP_TOOL_SUMMARIES } from "@/lib/mcpTools";
import { MCP_TAB_LABELS, MCP_TABS, mcpTabForHash, mcpTabPath } from "@/lib/mcpTabs";

/**
 * Admin > Communications > MCP (`/admin/mcp`): connect a coding harness in
 * three steps (private-repo/1p/plans/easy-mcp/details/build-log.md, lane 7). 1, a key: create one, or
 * choose an existing one and paste or reissue it; 2, the harness, Claude Code
 * first, with one prompt that has the harness do it all, or the lines to do it
 * by hand; 3, the line that has it watch. Every prompt and line carries the
 * key the page holds, which lives in memory only, or `<your key>` without one.
 *
 * Driven through the real page against the runtime's real payload shapes:
 * `apikeys.create` and `apikeys.reissue` answer `{ record, token, contactId }`.
 */

const CREATED = "ek_created0123456789abcdefghijklmnopqrstuvwxyz0";
const SAVED = "ek_saved000123456789abcdefghijklmnopqrstuvwxyz0";
const REISSUED = "ek_reissued3456789abcdefghijklmnopqrstuvwxyz0";

const gateway = vi.hoisted(() => ({ httpBaseUrl: "" }));
const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));
const mocks = vi.hoisted(() => ({
  writeText: vi.fn(async (_text: string) => undefined),
  toastError: vi.fn(),
  scrollIntoView: vi.fn(),
}));

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_laptop",
    name: "Claude Code (laptop)",
    keyPrefix: SAVED.slice(0, 12),
    scopes: ["mcp.read", "mcp.chat"],
    createdAt: Date.now() - 3_600_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: Date.now() - 120_000,
    useCount: 3,
    storePreview: true,
    contactId: "contact_1",
    ...overrides,
  };
}

// One client for the page's whole life, as the app's context gives it: a new
// object per render would refetch the key list on every render.
vi.mock("@/gateway/hooks", () => {
  const client = {
    get httpBaseUrl() {
      return gateway.httpBaseUrl;
    },
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "apikeys.create") {
        const created = record({ id: "ak_new", name: params.name, scopes: params.scopes, keyPrefix: CREATED.slice(0, 12) });
        return { ok: true, payload: { record: created, token: CREATED, contactId: "contact_2" } };
      }
      if (method === "apikeys.reissue") {
        const listed = state.keys.find((key) => key.id === params.id) ?? record();
        return {
          ok: true,
          payload: { record: { ...listed, keyPrefix: REISSUED.slice(0, 12) }, token: REISSUED, contactId: "contact_1" },
        };
      }
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  };
  return { useGateway: () => client, useGatewayStatus: () => ({ status: "connected" }) };
});

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

import Mcp from "@/pages/Mcp";

/** Anything shaped like a real key. */
const REAL_KEY = /ek_[A-Za-z0-9_-]{4,}/;

/** The text on screen of the copy block a label names (a figure holding one code block). */
function codeIn(label: string): string {
  const block = screen.getByRole("figure", { name: label });
  return block.querySelector("pre")?.textContent ?? "";
}

/** What the copy button of that block puts on the clipboard. */
async function copied(label: string): Promise<string> {
  mocks.writeText.mockClear();
  fireEvent.click(screen.getByRole("button", { name: `Copy ${label}` }));
  await waitFor(() => expect(mocks.writeText).toHaveBeenCalledTimes(1));
  return mocks.writeText.mock.calls[0][0];
}

/** Where the router is, so a tab's address can be checked. */
function PathProbe() {
  return <div data-testid="path">{useLocation().pathname}</div>;
}

function renderPage(path: string = MCP_PAGE_PATH) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Mcp />
      <PathProbe />
    </MemoryRouter>,
  );
}

/** One of the page's own tabs, which are routes: Access, Harnesses, Watch, Permissions, Signed connections. */
function goToTab(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** Radix tabs switch on mouse-down, as a pointer does. */
function openTab(name: string) {
  fireEvent.mouseDown(screen.getByRole("tab", { name }));
}

async function chooseKey(name: RegExp | string) {
  fireEvent.click(screen.getByRole("combobox", { name: "Harness key" }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

async function createKey(name = "Claude Code (laptop)") {
  fireEvent.change(await screen.findByPlaceholderText("Claude Code (laptop)"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  await screen.findByText(/New key, filled into every setup prompt/);
}

function callsTo(method: string) {
  return state.calls.filter((call) => call.method === method);
}

beforeEach(() => {
  gateway.httpBaseUrl = "";
  state.keys = [];
  state.calls = [];
  mocks.writeText.mockClear();
  mocks.toastError.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
  // jsdom lays nothing out: Radix Select scrolls its options into view.
  Element.prototype.scrollIntoView = mocks.scrollIntoView;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("where the MCP page sits", () => {
  it("is in Admin > Communications, right after Sharing", () => {
    const group = ADMIN_NAV.find((node) => node.key === "admin-connections");
    const routes = (group?.children ?? []).map((child) => child.to);
    expect(routes.indexOf(MCP_PAGE_PATH)).toBe(routes.indexOf("/admin/agent-sharing") + 1);
    expect(group?.children?.find((child) => child.to === MCP_PAGE_PATH)?.label).toBe("MCP");
  });

  it("has a route, a title, and is found by the Admin search", () => {
    expect(readFileSync("src/App.tsx", "utf8")).toContain('<Route path="/admin/mcp" element={<Mcp />} />');
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/mcp": { title: "MCP"');
    const gates = { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false };
    const tree = filterNavTree(ADMIN_NAV, gates);
    expect(searchAdminPages("mcp", tree)[0]?.to).toBe(MCP_PAGE_PATH);
    expect(searchAdminPages("harness", tree).map((row) => row.to)).toContain(MCP_PAGE_PATH);
  });
});

describe("the MCP page's tabs", () => {
  it("gives each part a tab that is its own address, Access at the bare path", () => {
    expect(MCP_TABS.map((tab) => [MCP_TAB_LABELS[tab], mcpTabPath(tab)])).toEqual([
      ["Access", "/admin/mcp"],
      ["Harnesses", "/admin/mcp/harnesses"],
      ["Watch", "/admin/mcp/watch"],
      ["Permissions", "/admin/mcp/permissions"],
      ["Signed connections", "/admin/mcp/signed-connections"],
    ]);
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/mcp/:tab" element={<Mcp />} />');
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    for (const tab of MCP_TABS) expect(layout, tab).toContain(`"${mcpTabPath(tab)}": { title: "MCP"`);
  });

  it("moves between tabs by address, each with its own heading and line", () => {
    renderPage();
    for (const [label, heading] of [
      ["Harnesses", "Set up a harness"],
      ["Watch", "Watch"],
      ["Permissions", "What a harness can do"],
      ["Signed connections", "Signed connections"],
      ["Access", "Access"],
    ] as const) {
      goToTab(label);
      const tab = MCP_TABS.find((value) => MCP_TAB_LABELS[value] === label);
      expect(screen.getByTestId("path").textContent, label).toBe(mcpTabPath(tab ?? "access"));
      expect(screen.getByRole("button", { name: label }).getAttribute("aria-current"), label).toBe("page");
      expect(screen.getByRole("heading", { level: 2, name: heading }), label).toBeTruthy();
    }
  });

  it("lands an old link to a section of the one-page layout on that section's tab", async () => {
    expect(mcpTabForHash("#signed-connections")).toBe("signed");
    expect(mcpTabForHash("#mcp-step-key")).toBe("access");
    expect(mcpTabForHash("#mcp-step-harness")).toBe("harnesses");
    expect(mcpTabForHash("#mcp-step-watch")).toBe("watch");
    expect(mcpTabForHash("#something-else")).toBeNull();
    renderPage(`${MCP_PAGE_PATH}#signed-connections`);
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/mcp/signed-connections"));
    expect(screen.getByRole("heading", { level: 2, name: "Signed connections" })).toBeTruthy();
    cleanup();
    renderPage(`${MCP_PAGE_PATH}#mcp-step-watch`);
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/mcp/watch"));
  });

  it("says in its header and its menu line that it holds both sides: harnesses in, signed connections out", () => {
    renderPage();
    const row = ADMIN_NAV.flatMap((node) => node.children ?? []).find((child) => child.to === MCP_PAGE_PATH);
    expect(row?.description).toMatch(/harness/i);
    expect(row?.description).toMatch(/outside services/i);
    expect(screen.getByText(/sign in to outside services and their MCP servers/)).toBeTruthy();
  });
});

describe("the MCP page, before it holds a key", () => {
  it("gives the server address built from the instance's own origin, with a copy button", async () => {
    renderPage();
    const address = document.querySelector("[data-mcp-server-url]");
    expect(address?.textContent).toBe(`${window.location.origin}/mcp`);
    fireEvent.click(screen.getByRole("button", { name: "Copy server address" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(`${window.location.origin}/mcp`));
  });

  it("prefers the origin the runtime answers on, when the page is served from elsewhere", () => {
    gateway.httpBaseUrl = "https://player-one.example.test";
    renderPage();
    expect(document.querySelector("[data-mcp-server-url]")?.textContent).toBe("https://player-one.example.test/mcp");
    goToTab("Harnesses");
    expect(codeIn("Claude Code agent prompt")).toContain("https://player-one.example.test/mcp");
  });

  it("starts on Claude Code, with the prompt that has the agent do it all", () => {
    renderPage(mcpTabPath("harnesses"));
    expect(DEFAULT_HARNESS).toBe("claude-code");
    expect(HARNESSES.map((harness) => harness.label)).toEqual(["Claude Code", "Codex", "Cursor", "VS Code", "Other"]);
    expect(within(screen.getByRole("tablist", { name: "Harness" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(
      ["Claude Code", "Codex", "Cursor", "VS Code", "Other"],
    );
    expect(screen.getByRole("tab", { name: "Claude Code" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Let the agent do it" }).getAttribute("aria-selected")).toBe("true");

    const prompt = codeIn("Claude Code agent prompt");
    expect(prompt).toBe(harnessAgentPrompt("claude-code", window.location.origin, null));
    // The add-server command, the origin and setup, in the one prompt.
    expect(prompt).toContain(
      `claude mcp add --transport http player-one ${window.location.origin}/mcp --header "Authorization: Bearer ${HARNESS_KEY_PLACEHOLDER}" --scope user`,
    );
    expect(prompt).toContain(`Call the ${MCP_SETUP_TOOL} tool on the player-one server`);
    expect(prompt).toContain("what to do to load it");
    expect(prompt).toContain("/mcp");
  });

  it("says <your key> everywhere, asks the harness to ask for it, and sends the operator back to Access", async () => {
    renderPage(mcpTabPath("harnesses"));
    expect(codeIn("Claude Code agent prompt")).toContain(`Where it says ${HARNESS_KEY_PLACEHOLDER}, ask me for my Player One key first.`);
    const nudge = document.querySelector("[data-harness-no-key]") as HTMLElement;
    expect(nudge.textContent).toContain(HARNESS_KEY_PLACEHOLDER);
    fireEvent.click(within(nudge).getByRole("button", { name: "Choose a key" }));
    expect(screen.getByTestId("path").textContent).toBe(MCP_PAGE_PATH);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Harness key" })));

    goToTab("Harnesses");
    openTab("Do it myself");
    expect(codeIn("Claude Code setup")).toContain(`Bearer ${HARNESS_KEY_PLACEHOLDER}`);
    expect(document.body.textContent ?? "").not.toMatch(REAL_KEY);
  });

  it("gives the watch line a tab of its own", async () => {
    renderPage(mcpTabPath("watch"));
    expect(codeIn("Watch prompt")).toBe(HARNESS_WATCH_PROMPT);
    expect(HARNESS_WATCH_PROMPT).toBe(
      "Connect to Player One and watch your inbox; take up what arrives and answer in the same chat.",
    );
  });

  it("opens on Access, and keeps each other part on a tab of its own", () => {
    renderPage();
    expect(document.querySelector("[data-mcp-server-url]")).not.toBeNull();
    expect(screen.queryByRole("tablist", { name: "Harness" })).toBeNull();
    expect(document.querySelector("[data-mcp-capabilities]")).toBeNull();
    expect(screen.queryByRole("link", { name: "Download SKILL.md" })).toBeNull();
    expect(screen.queryByRole("figure", { name: "Stdio config" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Signed connections" })).toBeNull();
  });

  it("links to API keys > MCP to manage keys", () => {
    renderPage();
    expect(screen.getByRole("link", { name: "Manage keys" }).getAttribute("href")).toBe(HARNESS_KEYS_PATH);
  });
});

describe("step 1: the key", () => {
  it("starts on a new key when there are none, with every permission on but Owner, and creates it", async () => {
    renderPage();
    await screen.findByRole("form", { name: "Create a harness key" });
    for (const name of ["Read", "Chat", "Decide", "Notify", "Memory"]) {
      expect(screen.getByRole("button", { name }).getAttribute("aria-pressed"), name).toBe("true");
    }
    expect(screen.getByRole("button", { name: "Owner" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/Owner lets agents treat its messages as yours/)).toBeTruthy();

    await createKey("  Claude Code (laptop)  ");
    expect(callsTo("apikeys.create")).toEqual([
      {
        method: "apikeys.create",
        params: {
          name: "Claude Code (laptop)",
          scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify", "mcp.memory"],
        },
      },
    ]);
    // The form is gone, so focus lands on the key's Copy rather than the page body.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy key" }));
    // Masked until Show, copied in full.
    const shown = document.querySelector("[data-harness-key-value]") as HTMLElement;
    expect(shown.textContent).toBe(`${CREATED.slice(0, 12)}••••••••`);
    fireEvent.click(screen.getByRole("button", { name: "Show key" }));
    expect(shown.textContent).toBe(CREATED);
    fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(CREATED));
  });

  it("sends Owner only with Chat, and drops it when Chat goes", async () => {
    renderPage();
    await screen.findByRole("form", { name: "Create a harness key" });
    fireEvent.click(screen.getByRole("button", { name: "Owner" }));
    expect(screen.getByRole("button", { name: "Owner" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect((screen.getByRole("button", { name: "Owner" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Owner needs Chat.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(screen.getByRole("button", { name: "Owner" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Owner" }));
    fireEvent.click(screen.getByRole("button", { name: "Decide" }));

    await createKey();
    expect(callsTo("apikeys.create")[0].params.scopes).toEqual(["mcp.read", "mcp.chat", "mcp.notify", "mcp.memory", "mcp.owner"]);
  });

  it("will not create a key with no name or that may do nothing", async () => {
    renderPage();
    await screen.findByRole("form", { name: "Create a harness key" });
    const create = screen.getByRole("button", { name: "Create key" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Claude Code (laptop)"), { target: { value: "Laptop" } });
    expect(create.disabled).toBe(false);
    for (const name of ["Read", "Chat", "Decide", "Notify", "Memory"]) fireEvent.click(screen.getByRole("button", { name }));
    expect(create.disabled).toBe(true);
    expect(callsTo("apikeys.create")).toEqual([]);
  });

  it("offers the existing MCP keys with their permissions and last use, and never a revoked, expired or model key", async () => {
    state.keys = [
      record(),
      record({ id: "ak_old", name: "Old laptop", revokedAt: Date.now() - 1_000 }),
      record({ id: "ak_gone", name: "Expired laptop", expiresAt: Date.now() - 1_000 }),
      record({ id: "ak_model", name: "Partner app", scopes: ["completions"], contactId: null }),
    ];
    renderPage();
    await waitFor(() => expect(callsTo("apikeys.list").length).toBeGreaterThan(0));
    fireEvent.click(await screen.findByRole("combobox", { name: "Harness key" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Create new key", "Claude Code (laptop) Read, Chat · last used 2m ago"]);
  });

  it("takes a pasted key for an existing one, checks it against the key's prefix, and fills it in", async () => {
    state.keys = [record()];
    renderPage();
    await chooseKey(/Claude Code \(laptop\)/);
    const paste = screen.getByRole("textbox", { name: "Paste the key" });
    fireEvent.change(paste, { target: { value: CREATED } });
    expect(paste.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(`That is not this key: it starts with ${SAVED.slice(0, 12)}.`)).toBeTruthy();
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(HARNESS_KEY_PLACEHOLDER);

    // The chosen key is the page's, so it is still chosen back on Access.
    goToTab("Access");
    fireEvent.change(screen.getByRole("textbox", { name: "Paste the key" }), { target: { value: ` ${SAVED} ` } });
    expect(screen.queryByRole("textbox", { name: "Paste the key" })).toBeNull();
    expect(screen.getByText("Filled into every setup prompt and line, and kept on this page only.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy key" }));
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${SAVED}`);
    expect(callsTo("apikeys.reissue")).toEqual([]);
  });

  it("reissues an existing key only after a confirm that says the old secret stops", async () => {
    state.keys = [record()];
    renderPage();
    await chooseKey(/Claude Code \(laptop\)/);
    fireEvent.click(screen.getByRole("button", { name: "Reissue key" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Reissue Claude Code (laptop)?")).toBeTruthy();
    expect(within(confirm).getByText(/the old one stops working at once/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsTo("apikeys.reissue")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Reissue key" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reissue key" }));
    await screen.findByText(/New secret; the old one no longer works/);
    expect(callsTo("apikeys.reissue")).toEqual([{ method: "apikeys.reissue", params: { id: "ak_laptop" } }]);
    expect(document.querySelector("[data-harness-key-value]")?.textContent).toBe(`${REISSUED.slice(0, 12)}••••••••`);
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${REISSUED}`);
  });

  it("keeps a held key while the operator looks at another, and brings it back", async () => {
    state.keys = [record(), record({ id: "ak_desk", name: "Desktop", keyPrefix: "ek_desk00000" })];
    renderPage();
    await chooseKey(/Claude Code \(laptop\)/);
    fireEvent.change(screen.getByRole("textbox", { name: "Paste the key" }), { target: { value: SAVED } });
    await chooseKey(/Desktop/);
    expect(screen.getByRole("textbox", { name: "Paste the key" })).toBeTruthy();
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(HARNESS_KEY_PLACEHOLDER);
    goToTab("Access");
    await chooseKey(/Claude Code \(laptop\)/);
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${SAVED}`);
  });

  it("never writes a key to localStorage or sessionStorage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    state.keys = [record(), record({ id: "ak_desk", name: "Desktop", keyPrefix: REISSUED.slice(0, 12) })];
    renderPage();
    await chooseKey("Create new key");
    await createKey("Fresh laptop");
    await chooseKey(/Claude Code \(laptop\)/);
    fireEvent.change(screen.getByRole("textbox", { name: "Paste the key" }), { target: { value: SAVED } });
    await chooseKey(/Desktop/);
    fireEvent.click(screen.getByRole("button", { name: "Reissue key" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reissue key" }));
    await screen.findByText(/New secret; the old one no longer works/);
    fireEvent.click(screen.getByRole("button", { name: "Show key" }));

    const stored = [...setItem.mock.calls.flat(), ...Object.values(localStorage), ...Object.values(sessionStorage)].join("\n");
    for (const token of [CREATED, SAVED, REISSUED]) {
      expect(stored).not.toContain(token);
      expect(stored).not.toContain(token.slice(12));
    }
  });
});

describe("step 2: every prompt and line carries the key the page holds", () => {
  it("fills the held key into every harness's agent prompt and by-hand lines, and masks it on screen", async () => {
    renderPage();
    await createKey();
    // The key made on Access stays held on Harnesses: one page, two tabs.
    goToTab("Harnesses");
    const origin = window.location.origin;
    for (const harness of HARNESSES) {
      openTab(harness.label);
      openTab("Let the agent do it");
      const label = `${harness.label} agent prompt`;
      expect(await copied(label), label).toBe(harnessAgentPrompt(harness.id, origin, CREATED));
      expect(codeIn(label)).not.toContain(CREATED);
      expect(codeIn(label)).toContain(`${CREATED.slice(0, 12)}••••••••`);
      expect(codeIn(label)).not.toContain(HARNESS_KEY_PLACEHOLDER);

      openTab("Do it myself");
      for (const snippet of harnessAddByHand(harness.id, origin, CREATED)) {
        expect(snippet.text).toContain(`Bearer ${CREATED}`);
        expect(await copied(`${snippet.label} setup`)).toBe(snippet.text);
      }
      // The short prompt names the key, and never carries it: the key is in the settings by then.
      expect(await copied("Setup prompt")).toBe(harnessSetupPrompt(origin, "Claude Code (laptop)"));
    }
    // Show, on Access, reveals it in the blocks too.
    goToTab("Access");
    fireEvent.click(screen.getByRole("button", { name: "Show key" }));
    goToTab("Harnesses");
    openTab("Other");
    openTab("Do it myself");
    expect(codeIn("Setup prompt")).not.toContain(CREATED);
    expect(codeIn("Any MCP client setup")).toContain(CREATED);
    expect(document.querySelector("[data-harness-no-key]")).toBeNull();
  });

  it("carries the key into the config for clients that run only local servers", async () => {
    renderPage();
    await createKey();
    goToTab("Harnesses");
    expect(await copied("Stdio config")).toBe(harnessStdioConfig(window.location.origin, CREATED));
    expect(JSON.parse(harnessStdioConfig(window.location.origin, CREATED))).toEqual({
      mcpServers: {
        "player-one": {
          command: "npx",
          args: ["mcp-remote", `${window.location.origin}/mcp`, "--header", "Authorization:${AUTH_HEADER}"],
          env: { AUTH_HEADER: `Bearer ${CREATED}` },
        },
      },
    });
  });
});

describe("the prompts", () => {
  it("has each harness add the server the way its own documentation says", () => {
    const origin = "https://player-one.example.test/";
    const add = (harness: (typeof HARNESSES)[number]["id"]) => harnessAgentPrompt(harness, origin, "ek_x");
    expect(add("claude-code")).toContain(
      'claude mcp add --transport http player-one https://player-one.example.test/mcp --header "Authorization: Bearer ek_x" --scope user',
    );
    expect(add("codex")).toContain(
      '[mcp_servers.player-one]\nurl = "https://player-one.example.test/mcp"\nhttp_headers = { Authorization = "Bearer ek_x" }',
    );
    expect(add("codex")).toContain("~/.codex/config.toml");
    expect(add("cursor")).toContain("~/.cursor/mcp.json");
    expect(add("vscode")).toContain(
      `code --add-mcp '{"name":"player-one","type":"http","url":"https://player-one.example.test/mcp","headers":{"Authorization":"Bearer ek_x"}}'`,
    );
    expect(add("other")).toContain('npx mcp-remote https://player-one.example.test/mcp --header "Authorization: Bearer ek_x"');
    for (const harness of HARNESSES) {
      const prompt = add(harness.id);
      expect(prompt).toContain(`the ${MCP_SETUP_TOOL} tool`);
      expect(prompt).not.toContain(HARNESS_KEY_PLACEHOLDER);
      expect(prompt).toContain("not this project's files");
    }
    expect(add("claude-code")).toContain("where it says for Claude Code.");
    expect(add("other")).toContain("where it says for your harness.");
  });

  it("names the key in the short setup prompt only when it is given one, and never carries a key", () => {
    expect(harnessSetupPrompt("https://player-one.example.test/", "Claude Code (laptop)")).toContain(
      'at https://player-one.example.test/mcp, as the MCP server "player-one", with the key "Claude Code (laptop)".',
    );
    expect(harnessSetupPrompt("https://player-one.example.test", "  ")).not.toContain("with the key");
    expect(harnessSetupPrompt("https://player-one.example.test")).toContain(`the ${MCP_SETUP_TOOL} tool`);
    expect(harnessSetupPrompt("https://player-one.example.test")).not.toContain("Bearer");
  });
});

describe("the Permissions and Harnesses tabs", () => {
  it("lists every tool under the scope that opens it, setup under every key, and says what Owner means", () => {
    renderPage(mcpTabPath("permissions"));
    const capabilities = document.querySelector("[data-mcp-capabilities]") as HTMLElement;
    for (const tool of MCP_TOOL_SUMMARIES) {
      const group = capabilities.querySelector(`[data-mcp-scope="${tool.scope}"]`) as HTMLElement;
      expect(group, tool.scope).not.toBeNull();
      expect(within(group).getByText(tool.name)).toBeTruthy();
    }
    expect(within(capabilities.querySelector('[data-mcp-scope="any"]') as HTMLElement).getByText("Every key")).toBeTruthy();
    const model = capabilities.querySelector('[data-mcp-scope="mcp.model"]') as HTMLElement;
    expect(model.textContent).toContain("Change a chat's model");
    expect(model.textContent).toContain("Off unless you turn it on");
    expect(model.textContent).toContain("/model provider/model");
    const owner = capabilities.querySelector('[data-mcp-scope="mcp.owner"]') as HTMLElement;
    expect(owner.textContent).toContain("Owner");
    expect(owner.textContent).toContain("Off unless you turn it on");
    expect(owner.textContent).toContain("your authority");
  });

  it("offers the Player One skill to download or copy, at the version its own front matter carries", async () => {
    renderPage(mcpTabPath("harnesses"));
    // The text opens on request, under the setup it belongs to.
    expect(screen.queryByRole("figure", { name: "Player One skill" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show the skill" }));
    expect(HARNESS_SKILL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(HARNESS_SKILL_VERSION).toBe(readHarnessSkillVersion(HARNESS_SKILL_TEXT));
    const download = screen.getByRole("link", { name: "Download SKILL.md" });
    expect(download.getAttribute("download")).toBe("SKILL.md");
    const href = download.getAttribute("href") ?? "";
    expect(decodeURIComponent(href.slice(href.indexOf(",") + 1))).toBe(HARNESS_SKILL_TEXT);
    expect(codeIn("Player One skill")).toBe(HARNESS_SKILL_TEXT);
    expect(document.querySelector("[data-mcp-skill-locations]")?.textContent).toContain("~/.claude/skills/player-one/SKILL.md");
    expect(await copied("Player One skill")).toBe(HARNESS_SKILL_TEXT);
  });
});

describe("readHarnessSkillVersion", () => {
  it("reads metadata.version from the front matter and nothing else", () => {
    expect(readHarnessSkillVersion('---\nname: player-one\nmetadata:\n  version: "2.3.4"\n---\n# PlayerOne\n')).toBe("2.3.4");
    expect(readHarnessSkillVersion("---\nname: player-one\nversion: 2.3.4\n---\n")).toBeNull();
    expect(readHarnessSkillVersion("# PlayerOne\n\nmetadata:\n  version: 9.9.9\n")).toBeNull();
  });
});

describe("the MCP page's assist coverage", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("has a page skill that the Admin router, the page directory and the sitemap all name", () => {
    const skill = read("../runtime/assets/skill-data/ui-mcp/SKILL.md");
    expect(skill).toMatch(/^name: ui-mcp$/m);
    expect(skill).toMatch(/^parent: ui-admin$/m);
    expect(skill).toContain("/admin/api-keys/mcp");
    expect(skill).toContain("Reissue");
    expect(skill).toContain("Let the agent do it");
    expect(read("src/pages/mcp/mcp-assist.ts")).toContain('skills: ["ui-mcp"]');
    expect(read("../runtime/assets/skill-data/ui-admin/SKILL.md")).toContain("| MCP (`/admin/mcp`) | the `ui-mcp` skill |");
    expect(read("../runtime/assets/skills/ui-assistant-sitemap/SKILL.md")).toContain("(`/admin/mcp`)");
    const pages = read("../runtime/assets/skills/admin-ui-pages/SKILL.md");
    expect(pages).toContain("| `/admin/mcp` | MCP: Access |");
    expect(pages).toContain("| `/admin/mcp/signed-connections` | MCP: Signed connections |");
    expect(pages).toContain("| `/admin/api-keys/mcp` | API keys: MCP |");
  });
});

describe("leaving with a new key that was never copied", () => {
  /** Whether leaving the page now would be stopped to ask. */
  function unloadIsHeld(): boolean {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it("asks before the page is closed or left by a link, and stays when told to", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderPage();
    await createKey();
    expect(unloadIsHeld()).toBe(true);
    const leave = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    screen.getByRole("link", { name: /Manage keys/ }).dispatchEvent(leave);
    expect(confirm).toHaveBeenCalledWith(UNSAVED_HARNESS_KEY_WARNING);
    expect(leave.defaultPrevented).toBe(true);
  });

  it("stops asking once the key, or a prompt carrying it, is copied", async () => {
    renderPage();
    await createKey();
    // Moving to another tab is not leaving: the key goes with the page.
    goToTab("Harnesses");
    expect(unloadIsHeld()).toBe(true);
    expect(await copied("Claude Code agent prompt")).toMatch(REAL_KEY);
    expect(unloadIsHeld()).toBe(false);

    cleanup();
    renderPage();
    await createKey();
    fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
    expect(unloadIsHeld()).toBe(false);
  });

  it("asks again after a reissue, since the new secret is copied nowhere yet", async () => {
    state.keys = [record()];
    renderPage();
    await chooseKey(/Claude Code \(laptop\)/);
    fireEvent.click(screen.getByRole("button", { name: "Reissue key" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reissue key" }));
    await screen.findByText(/New secret; the old one no longer works/);
    expect(unloadIsHeld()).toBe(true);
  });

  it("never asks about a key the operator pasted: it is theirs already", async () => {
    state.keys = [record()];
    renderPage();
    await chooseKey(/Claude Code \(laptop\)/);
    fireEvent.change(screen.getByRole("textbox", { name: "Paste the key" }), { target: { value: SAVED } });
    await screen.findByText("Filled into every setup prompt and line, and kept on this page only.");
    expect(unloadIsHeld()).toBe(false);
  });
});

/**
 * The page as the app mounts it: its tabs are two route entries (`/admin/mcp` and `/admin/mcp/:tab`),
 * so a tab switch moves between routes, and a key held in the page must survive that.
 */
function renderApp(path: string = MCP_PAGE_PATH) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/mcp" element={<Mcp />} />
        <Route path="/admin/mcp/:tab" element={<Mcp />} />
      </Routes>
      <PathProbe />
    </MemoryRouter>,
  );
}

/** The agent prompt block of the harness on show: the whole block, which copies on a click. */
function promptBlock(label = "Claude Code agent prompt") {
  return screen.getByRole("button", { name: `Click to copy ${label}` });
}

describe("the key chosen on Access is the one Harnesses uses", () => {
  const SECRET_GONE = "This key\u2019s secret was shown only when it was made. Make a new key, or paste it in.";

  it("carries a key made on Access to Harnesses, and keeps it through every tab and back", async () => {
    renderApp();
    await createKey();
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${CREATED}`);
    goToTab("Watch");
    goToTab("Harnesses");
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${CREATED}`);
    goToTab("Access");
    expect(screen.getByLabelText("Claude Code (laptop) key")).toBeTruthy();
    expect(document.querySelector("[data-harness-key-held=created]")).not.toBeNull();
  });

  it("shows a key selected on Access on Harnesses by name, and says its secret is not there", async () => {
    state.keys = [record()];
    renderApp();
    await chooseKey(/Claude Code \(laptop\)/);
    goToTab("Harnesses");

    const notice = document.querySelector("[data-harness-key-secret-missing]") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice.textContent).toContain("Claude Code (laptop)");
    expect(notice.textContent).toContain(SECRET_GONE);
    // Not the "nothing chosen" nudge, and not a silent blank.
    expect(document.querySelector("[data-harness-no-key]")).toBeNull();
    expect(within(notice).getByRole("textbox", { name: "Paste the key" })).toBeTruthy();
    expect(codeIn("Claude Code agent prompt")).toContain(HARNESS_KEY_PLACEHOLDER);
  });

  it("takes the secret pasted on Harnesses, checks it, and fills every prompt", async () => {
    state.keys = [record()];
    renderApp();
    await chooseKey(/Claude Code \(laptop\)/);
    goToTab("Harnesses");
    const paste = screen.getByRole("textbox", { name: "Paste the key" });
    fireEvent.change(paste, { target: { value: CREATED } });
    expect(paste.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector("[data-harness-key-secret-missing]")).not.toBeNull();

    fireEvent.change(paste, { target: { value: ` ${SAVED} ` } });
    expect(document.querySelector("[data-harness-key-secret-missing]")).toBeNull();
    expect(await copied("Claude Code agent prompt")).toContain(`Bearer ${SAVED}`);
    // The setup prompt names the key, still.
    openTab("Do it myself");
    expect(codeIn("Setup prompt")).toContain("Claude Code (laptop)");
    // And Access shows it held, as pasted.
    goToTab("Access");
    expect(document.querySelector("[data-harness-key-held=pasted]")).not.toBeNull();
  });

  it("keeps the selection through tab switches both ways, and follows a change of key", async () => {
    state.keys = [record(), record({ id: "ak_desk", name: "Desktop", keyPrefix: "ek_desk00000" })];
    renderApp();
    await chooseKey(/Claude Code \(laptop\)/);
    goToTab("Harnesses");
    goToTab("Permissions");
    goToTab("Harnesses");
    expect(document.querySelector("[data-harness-key-secret-missing=ak_laptop]")).not.toBeNull();

    goToTab("Access");
    await chooseKey(/Desktop/);
    goToTab("Harnesses");
    const notice = document.querySelector("[data-harness-key-secret-missing]") as HTMLElement;
    expect(notice.getAttribute("data-harness-key-secret-missing")).toBe("ak_desk");
    expect(notice.textContent).toContain("Desktop");
    goToTab("Access");
    // The dropdown still shows the choice made, not a blank.
    expect(screen.getByRole("combobox", { name: "Harness key" }).textContent).toContain("Desktop");
  });

  it("offers Make a new key on Harnesses, which opens the form on Access", async () => {
    state.keys = [record()];
    renderApp();
    await chooseKey(/Claude Code \(laptop\)/);
    goToTab("Harnesses");
    fireEvent.click(screen.getByRole("button", { name: "Make a new key" }));
    expect(screen.getByTestId("path").textContent).toBe(MCP_PAGE_PATH);
    expect(await screen.findByRole("form", { name: "Create a harness key" })).toBeTruthy();
  });

  it("still nudges to choose a key when nothing, or a new key not yet made, is chosen", async () => {
    state.keys = [record()];
    renderApp();
    goToTab("Harnesses");
    expect(document.querySelector("[data-harness-no-key]")).not.toBeNull();
    goToTab("Access");
    fireEvent.click(screen.getByRole("combobox", { name: "Harness key" }));
    fireEvent.click(await screen.findByRole("option", { name: "Create new key" }));
    goToTab("Harnesses");
    expect(document.querySelector("[data-harness-no-key]")).not.toBeNull();
    expect(document.querySelector("[data-harness-key-secret-missing]")).toBeNull();
  });
});

describe("a prompt copies whole when it is clicked anywhere on it", () => {
  it("copies the full agent prompt, key and all, though the key shows masked", async () => {
    renderApp();
    await createKey();
    goToTab("Harnesses");
    expect(codeIn("Claude Code agent prompt")).not.toContain(CREATED);
    mocks.writeText.mockClear();
    fireEvent.click(promptBlock());
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledTimes(1));
    expect(mocks.writeText.mock.calls[0][0]).toBe(harnessAgentPrompt(DEFAULT_HARNESS, window.location.origin, CREATED));
    // Copying the prompt counts as having copied the key: no leave warning afterwards.
    await waitFor(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  it("makes every prompt on the Harnesses, Watch and API keys surfaces a click-to-copy block", async () => {
    renderApp(mcpTabPath("harnesses"));
    openTab("Do it myself");
    expect(promptBlock("Claude Code setup")).toBeTruthy();
    expect(promptBlock("Setup prompt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the skill" }));
    expect(promptBlock("Player One skill")).toBeTruthy();
    expect(promptBlock("Stdio config")).toBeTruthy();
    goToTab("Watch");
    expect(promptBlock("Watch prompt")).toBeTruthy();
  });
});
