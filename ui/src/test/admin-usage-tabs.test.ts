import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { axisTokens, chartAverageLabel, usageTabForPath } from "@/pages/Usage";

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

describe("Usage in little room", () => {
  const page = readFileSync("src/pages/Usage.tsx", "utf8");

  it("writes the chart's token counts short enough for its axis", () => {
    expect([0, 950, 1_500, 65_000_000, 62_500_000, 1_250_000_000].map(axisTokens)).toEqual(["0", "950", "1.5K", "65M", "62.5M", "1.25B"]);
    expect(page).toContain('chartTab === "Tokens" ? axisTokens');
  });

  it("writes the average as the axis writes its counts, from a billion tokens a day too", () => {
    expect(axisTokens(1_200_000_000)).toBe("1.2B");
    expect(chartAverageLabel("Tokens", 1_204_600_000.4)).toBe("avg 1.2B");
    expect(chartAverageLabel("Tokens", 172_085_857)).toBe("avg 172.09M");
    expect(chartAverageLabel("Cost", 45.486)).toBe("avg $45.49");
    expect(chartAverageLabel("Messages", 2_600.4)).toBe(`avg ${(2_600).toLocaleString()}`);
  });

  it("goes by the room the page has, which the menu and the side chat take from, not by the window's width", () => {
    expect(page).toContain("[container-name:usage] [container-type:inline-size]");
    // The tiles, the period picker's two places and the tables, in the page and in its skeleton.
    expect(page).not.toMatch(/\b(?:sm|md|lg|xl):(?:grid-cols-\d|hidden|block)\b/);
  });
});
