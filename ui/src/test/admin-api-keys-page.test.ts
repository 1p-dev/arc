import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { HARNESS_KEYS_PATH } from "@/lib/harnessConnect";
import { API_KEYS_TAB_LABELS, API_KEYS_TABS, apiKeysTabPath } from "@/lib/apiKeysTabs";

/**
 * API keys were a section on LLM Endpoints, which read as though a key were a
 * setting of the protocol. A key is a credential: shown once, and revoking one
 * cuts an app off. It belongs under Security with the Vault and Devices.
 */
const app = readFileSync("src/App.tsx", "utf8");
const keys = readFileSync("src/pages/ApiKeys.tsx", "utf8");
const endpoints = readFileSync("src/pages/Endpoints.tsx", "utf8");
const layout = readFileSync("src/components/Layout.tsx", "utf8");

function group(key: string) {
  return ADMIN_NAV.find((node) => node.key === key)?.children ?? [];
}

describe("Admin > API keys", () => {
  it("sits under Security, not Models", () => {
    expect(group("admin-security").map((c) => c.to)).toContain("/admin/api-keys");
    expect(group("admin-models").map((c) => c.to)).not.toContain("/admin/api-keys");
    expect(app).toContain('<Route path="/admin/api-keys" element={<ApiKeys />} />');
  });

  it("has two routed tabs, LLM endpoints at the bare path and MCP at its own, each with a title", () => {
    expect(API_KEYS_TABS.map((tab) => [API_KEYS_TAB_LABELS[tab], apiKeysTabPath(tab)])).toEqual([
      ["LLM endpoints", "/admin/api-keys"],
      ["MCP", HARNESS_KEYS_PATH],
    ]);
    expect(HARNESS_KEYS_PATH).toBe("/admin/api-keys/mcp");
    expect(app).toContain('<Route path="/admin/api-keys/mcp" element={<ApiKeys />} />');
    expect(layout).toContain('"/admin/api-keys/mcp": { title: "API keys"');
    // A static route, not `:tab`: any other segment (the retired call log
    // among them) stays unknown rather than landing on a tab.
    expect(app).not.toContain('path="/admin/api-keys/:tab"');
  });

  it("owns the whole key lifecycle, so the work moved rather than being copied", () => {
    for (const call of ["apikeys.list", "apikeys.create", "apikeys.revoke"]) {
      expect(keys).toContain(call);
      expect(endpoints).not.toContain(call);
    }
    // The show-once dialog is the part that must not be duplicated.
    expect(keys).toContain("createdKey");
    expect(endpoints).not.toContain("createdKey");
  });

  it("leaves Endpoints a way through to the keys", () => {
    expect(endpoints).toContain('to="/admin/api-keys"');
  });

  it("links back, so neither page is a dead end", () => {
    expect(keys).toContain('to="/admin/endpoints"');
  });
});
