import { tabRoutePath } from "./tab-routes";

/**
 * The API keys page's tabs, one per kind of key, each its own route: LLM
 * endpoints at the bare path, for apps that call models, and MCP, for coding
 * harnesses. Here rather than in the page so the page, the routes and their
 * tests read one list.
 */
export type ApiKeysTab = "llm" | "mcp";

export const API_KEYS_BASE_PATH = "/admin/api-keys";
export const API_KEYS_TABS: readonly ApiKeysTab[] = ["llm", "mcp"];
export const API_KEYS_DEFAULT_TAB: ApiKeysTab = "llm";
export const API_KEYS_TAB_LABELS: Record<ApiKeysTab, string> = { llm: "LLM endpoints", mcp: "MCP" };

/**
 * The path a tab lives at. The MCP tab's is `HARNESS_KEYS_PATH` in
 * `harnessConnect`, the address every "create a key" link uses;
 * admin-api-keys-page.test.ts holds the two together.
 */
export function apiKeysTabPath(tab: ApiKeysTab): string {
  return tabRoutePath(API_KEYS_BASE_PATH, API_KEYS_DEFAULT_TAB, tab);
}
