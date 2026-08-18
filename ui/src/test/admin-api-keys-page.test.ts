import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

/**
 * API keys were a section on LLM Endpoints, which read as though a key were a
 * setting of the protocol. A key is a credential: shown once, and revoking one
 * cuts an app off. It belongs under Security with the Vault and Devices.
 */
const app = readFileSync("src/App.tsx", "utf8");
const keys = readFileSync("src/pages/ApiKeys.tsx", "utf8");
const endpoints = readFileSync("src/pages/Endpoints.tsx", "utf8");

function group(key: string) {
  return ADMIN_NAV.find((node) => node.key === key)?.children ?? [];
}

describe("Admin > API keys", () => {
  it("sits under Security, not Models", () => {
    expect(group("admin-security").map((c) => c.to)).toContain("/admin/api-keys");
    expect(group("admin-models").map((c) => c.to)).not.toContain("/admin/api-keys");
    expect(app).toContain('<Route path="/admin/api-keys" element={<ApiKeys />} />');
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
