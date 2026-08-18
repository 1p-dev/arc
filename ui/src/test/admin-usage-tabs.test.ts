import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { usageTabForPath } from "@/pages/Usage";

const app = readFileSync("src/App.tsx", "utf8");
const apiKeysPage = readFileSync("src/pages/ApiKeys.tsx", "utf8");
const layout = readFileSync("src/components/Layout.tsx", "utf8");

/**
 * Usage is two routed tabs: what was spent, and what was actually sent. Each is
 * a real URL so a deep link opens the view it names and Back walks between them.
 *
 * The call log used to be a page of its own under API keys, which is where
 * nobody looked for it. It lives here now, and the API keys page is unchanged.
 */
describe("Usage tabs", () => {
  it("resolves every tab from its own route", () => {
    expect(usageTabForPath("/admin/usage")).toBe("overview");
    expect(usageTabForPath("/admin/usage/calls")).toBe("calls");
  });

  it("falls back to the default tab for an unknown segment", () => {
    expect(usageTabForPath("/admin/usage/nonsense")).toBe("overview");
    expect(usageTabForPath("/admin/usage/")).toBe("overview");
  });

  it("registers both tab routes on the same page component", () => {
    expect(app).toContain('<Route path="/admin/usage" element={<Usage />} />');
    expect(app).toContain('<Route path="/admin/usage/calls" element={<Usage />} />');
  });

  it("keeps the removed standalone call log page gone", () => {
    expect(app).not.toContain("ApiKeyCalls");
    expect(app).not.toContain("/admin/api-keys/calls");
  });

  it("leaves the API keys page as it was, with no call log entry points", () => {
    expect(apiKeysPage).not.toContain("api-keys/calls");
    expect(apiKeysPage).not.toContain("Call log");
    expect(apiKeysPage).not.toContain("setPreview");
  });

  it("gives each tab its own title in the layout route table", () => {
    expect(layout).toContain('"/admin/usage/calls"');
    expect(layout).not.toContain('"/admin/api-keys/calls"');
  });
});
