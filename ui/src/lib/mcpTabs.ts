import { MCP_PAGE_PATH } from "./harnessConnect";
import { tabRoutePath } from "./tab-routes";

/**
 * The MCP page's tabs, each its own route (Frank, 2026-11-15: "we should have
 * tabs for the MCP page, it's too much in one place"): Access at the bare
 * path, then `/admin/mcp/<slug>`. The first four are the inbound side, a
 * harness reaching this instance; Signed connections is the outbound side,
 * this instance's agents signing in to outside services. Here rather than in
 * the page so the page, the routes, the window titles and their tests read one
 * list.
 */
export type McpTab = "access" | "harnesses" | "watch" | "permissions" | "signed";

export const MCP_TABS: readonly McpTab[] = ["access", "harnesses", "watch", "permissions", "signed"];
export const MCP_DEFAULT_TAB: McpTab = "access";
export const MCP_TAB_SLUGS: Partial<Record<McpTab, string>> = { signed: "signed-connections" };

export const MCP_TAB_LABELS: Record<McpTab, string> = {
  access: "Access",
  harnesses: "Harnesses",
  watch: "Watch",
  permissions: "Permissions",
  signed: "Signed connections",
};

/**
 * Each tab's one line, under the page's shared header. Signed connections
 * draws its own section header and line (`components/mcp/SignedConnections`).
 */
export const MCP_TAB_DESCRIPTIONS: Record<Exclude<McpTab, "signed">, string> = {
  access: "The address a harness connects to, and the key it connects with. Give each harness a key of its own.",
  harnesses: "Set up Claude Code, Codex, Cursor, VS Code or another client: one prompt that has it do everything, or the lines by hand.",
  watch: "The line that has a connected harness take up the work your agents leave for it.",
  permissions: "What a harness may do, and the tools each permission opens. You choose them when you create its key.",
};

export function mcpTabPath(tab: McpTab): string {
  return tabRoutePath(MCP_PAGE_PATH, MCP_DEFAULT_TAB, tab, MCP_TAB_SLUGS);
}

/**
 * The tab an old link into the one-page MCP page lands on. Its sections were
 * anchors (`#mcp-step-key`, `#mcp-step-harness`, `#mcp-step-watch`,
 * `#signed-connections`), and links carrying them are in shipped skills and
 * in chats agents have already written. Null for any other hash.
 */
const TAB_FOR_HASH: Record<string, McpTab> = {
  "mcp-step-key": "access",
  "mcp-step-harness": "harnesses",
  "mcp-step-watch": "watch",
  "signed-connections": "signed",
};

export function mcpTabForHash(hash: string): McpTab | null {
  return TAB_FOR_HASH[hash.replace(/^#/, "")] ?? null;
}
