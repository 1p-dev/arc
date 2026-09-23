/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { searchAdminPages } from "@/lib/admin-search";
import {
  harnessConnectLines,
  harnessSetupPrompt,
  HARNESS_KEY_PLACEHOLDER,
  HARNESS_KEYS_PATH,
  MCP_PAGE_PATH,
} from "@/lib/harnessConnect";
import { HARNESS_SKILL_TEXT, HARNESS_SKILL_VERSION, readHarnessSkillVersion } from "@/lib/harnessSkill";
import { MCP_SETUP_TOOL, MCP_TOOL_SUMMARIES } from "@/lib/mcpTools";

/**
 * Admin > Communications > MCP (`/admin/mcp`): the one place that says how a
 * coding harness connects to this instance and what it can do
 * (planning/easy-mcp/README.md). Nothing on it is a secret: every line has
 * `<key>` where the key goes, and the page sends the operator to API keys >
 * MCP to make one.
 */

const gateway = vi.hoisted(() => ({ httpBaseUrl: "" }));
const mocks = vi.hoisted(() => ({ writeText: vi.fn(async () => undefined) }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    get httpBaseUrl() {
      return gateway.httpBaseUrl;
    },
    request: vi.fn(async () => ({ ok: true, payload: {} })),
    on: () => () => undefined,
  }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import Mcp from "@/pages/Mcp";

/** Anything shaped like a real key. The page must never show one. */
const REAL_KEY = /ek_[A-Za-z0-9_-]{4,}/;

/** The text of the copy block a label names (a figure holding one code block). */
function codeIn(label: string): string {
  const block = screen.getByRole("figure", { name: label });
  return block.querySelector("pre")?.textContent ?? "";
}

function renderPage() {
  render(
    <MemoryRouter initialEntries={[MCP_PAGE_PATH]}>
      <Mcp />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  gateway.httpBaseUrl = "";
  mocks.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});

afterEach(() => {
  cleanup();
});

describe("where the MCP page sits", () => {
  it("is in Admin > Communications, right after Agent Sharing", () => {
    const group = ADMIN_NAV.find((node) => node.key === "admin-connections");
    const routes = (group?.children ?? []).map((child) => child.to);
    expect(routes.indexOf(MCP_PAGE_PATH)).toBe(routes.indexOf("/admin/agent-sharing") + 1);
    expect(group?.children?.find((child) => child.to === MCP_PAGE_PATH)?.label).toBe("MCP");
  });

  it("has a route, a title, and is found by the Admin search", () => {
    expect(readFileSync("src/App.tsx", "utf8")).toContain('<Route path="/admin/mcp" element={<Mcp />} />');
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/mcp": { title: "MCP"');
    const gates = { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false };
    expect(searchAdminPages("mcp", gates)[0]?.to).toBe(MCP_PAGE_PATH);
    expect(searchAdminPages("harness", gates).map((row) => row.to)).toContain(MCP_PAGE_PATH);
  });
});

describe("the MCP page", () => {
  it("gives the server address built from the instance's own origin, with a copy button", async () => {
    renderPage();
    const address = document.querySelector("[data-mcp-server-url]");
    expect(address?.textContent).toBe(`${window.location.origin}/mcp`);
    fireEvent.click(screen.getByRole("button", { name: "Copy server address" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(`${window.location.origin}/mcp`));
  });

  it("prefers the origin the runtime answers on, when the page is served from elsewhere", () => {
    gateway.httpBaseUrl = "https://easy.example.test";
    renderPage();
    expect(document.querySelector("[data-mcp-server-url]")?.textContent).toBe("https://easy.example.test/mcp");
    expect(codeIn("Claude Code setup")).toContain("https://easy.example.test/mcp");
  });

  it("shows every connection line with <key> where the key goes, and never a real key", () => {
    renderPage();
    const expected = harnessConnectLines(window.location.origin, HARNESS_KEY_PLACEHOLDER);
    expect(expected.map((entry) => entry.harness)).toEqual([
      "Claude Code",
      "Codex",
      "Cursor",
      "VS Code",
      "Any MCP client",
      "Local-only clients",
    ]);
    for (const entry of expected) {
      const block = codeIn(`${entry.harness} setup`);
      expect(block).toBe(entry.line);
      expect(block).toContain(HARNESS_KEY_PLACEHOLDER);
    }
    expect(codeIn("Claude Code setup")).toBe(
      `claude mcp add --transport http easy ${window.location.origin}/mcp --header "Authorization: Bearer <key>"`,
    );
    expect(codeIn("Local-only clients setup")).toBe(
      `npx mcp-remote ${window.location.origin}/mcp --header "Authorization: Bearer <key>"`,
    );
    expect(document.body.textContent ?? "").not.toMatch(REAL_KEY);
  });

  it("links to API keys > MCP to make a key", () => {
    renderPage();
    const links = screen.getAllByRole("link", { name: /API keys → MCP/ });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe(HARNESS_KEYS_PATH);
    }
    expect(HARNESS_KEYS_PATH).toBe("/admin/api-keys/mcp");
  });

  it("gives a setup prompt with the instance's address and the setup tool, and no key", async () => {
    renderPage();
    const prompt = codeIn("Setup prompt");
    expect(prompt).toBe(harnessSetupPrompt(window.location.origin));
    expect(prompt).toContain(`${window.location.origin}/mcp`);
    expect(prompt).toContain(`${MCP_SETUP_TOOL} tool`);
    expect(prompt).not.toContain(HARNESS_KEY_PLACEHOLDER);
    expect(prompt).not.toContain("Bearer");
    expect(prompt).not.toMatch(REAL_KEY);
    // The page does not know which key is meant, so it names none.
    expect(prompt).not.toContain("with the key");

    fireEvent.click(screen.getByRole("button", { name: "Copy Setup prompt" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(prompt));
  });

  it("names the key in the prompt only when it is given one", () => {
    expect(harnessSetupPrompt("https://easy.example.test/", "Claude Code (laptop)")).toContain(
      'at https://easy.example.test/mcp, as the MCP server "easy", with the key "Claude Code (laptop)".',
    );
    expect(harnessSetupPrompt("https://easy.example.test", "  ")).not.toContain("with the key");
  });

  it("lists every tool under the scope that opens it, setup under every key, and says what Act as you means", () => {
    renderPage();
    const capabilities = document.querySelector("[data-mcp-capabilities]") as HTMLElement;
    for (const tool of MCP_TOOL_SUMMARIES) {
      const group = capabilities.querySelector(`[data-mcp-scope="${tool.scope}"]`) as HTMLElement;
      expect(group, tool.scope).not.toBeNull();
      expect(within(group).getByText(tool.name)).toBeTruthy();
    }
    expect(within(capabilities.querySelector('[data-mcp-scope="any"]') as HTMLElement).getByText("Every key")).toBeTruthy();
    const owner = capabilities.querySelector('[data-mcp-scope="mcp.owner"]') as HTMLElement;
    expect(owner.textContent).toContain("Act as you");
    expect(owner.textContent).toContain("Off unless you tick it");
    expect(owner.textContent).toContain("your authority");
  });

  it("says how Easy leaves work for a harness: connect to Easy and watch", () => {
    renderPage();
    const section = screen.getByRole("heading", { name: "Work Easy leaves for a harness" }).closest("section");
    expect(section?.textContent).toContain("connect to Easy and watch");
    expect(section?.textContent).toContain("inbox");
  });

  it("offers the Easy skill to download or copy, at the version its own front matter carries", async () => {
    renderPage();
    expect(HARNESS_SKILL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(HARNESS_SKILL_VERSION).toBe(readHarnessSkillVersion(HARNESS_SKILL_TEXT));
    const download = screen.getByRole("link", { name: "Download SKILL.md" });
    expect(download.getAttribute("download")).toBe("SKILL.md");
    const href = download.getAttribute("href") ?? "";
    expect(decodeURIComponent(href.slice(href.indexOf(",") + 1))).toBe(HARNESS_SKILL_TEXT);
    expect(codeIn("Easy skill")).toBe(HARNESS_SKILL_TEXT);
    expect(document.querySelector("[data-mcp-skill-locations]")?.textContent).toContain(
      "~/.claude/skills/easy/SKILL.md",
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy Easy skill" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(HARNESS_SKILL_TEXT));
  });
});

describe("readHarnessSkillVersion", () => {
  it("reads metadata.version from the front matter and nothing else", () => {
    expect(readHarnessSkillVersion('---\nname: easy\nmetadata:\n  version: "2.3.4"\n---\n# Easy\n')).toBe("2.3.4");
    expect(readHarnessSkillVersion("---\nname: easy\nversion: 2.3.4\n---\n")).toBeNull();
    expect(readHarnessSkillVersion("# Easy\n\nmetadata:\n  version: 9.9.9\n")).toBeNull();
  });
});

describe("the MCP page's assist coverage", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("has a page skill that the Admin router, the page directory and the sitemap all name", () => {
    const skill = read("../runtime/assets/skill-data/ui-mcp/SKILL.md");
    expect(skill).toMatch(/^name: ui-mcp$/m);
    expect(skill).toMatch(/^parent: ui-admin$/m);
    expect(skill).toContain("/admin/api-keys/mcp");
    expect(read("src/pages/Mcp.tsx")).toContain('skills: ["ui-mcp"]');
    expect(read("../runtime/assets/skill-data/ui-admin/SKILL.md")).toContain("| MCP (`/admin/mcp`) | the `ui-mcp` skill |");
    expect(read("../runtime/assets/skills/ui-assistant-sitemap/SKILL.md")).toContain("(`/admin/mcp`)");
    const pages = read("../runtime/assets/skills/admin-ui-pages/SKILL.md");
    expect(pages).toContain("| `/admin/mcp` | MCP |");
    expect(pages).toContain("| `/admin/api-keys/mcp` | API keys: MCP |");
  });
});
