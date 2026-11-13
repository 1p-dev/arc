import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ADMIN_NAV } from "@/components/nav/nav-tree";

/**
 * User was a tab on Branding, which put "the logo everyone sees" next to "your
 * own picture". It is its own page under Instance now, and the theme went with
 * it: browser-local, and nothing anyone else sees.
 */
const app = readFileSync("src/App.tsx", "utf8");
const branding = readFileSync("src/pages/admin/AdminSite.tsx", "utf8");
const user = readFileSync("src/pages/admin/AdminUser.tsx", "utf8");

function instanceChildren() {
  return ADMIN_NAV.find((node) => node.key === "admin-instance")?.children ?? [];
}

describe("Admin > User", () => {
  it("is its own page under Installation", () => {
    const row = instanceChildren().find((child) => child.to === "/admin/user");
    expect(row?.label).toBe("User");
    expect(app).toContain('<Route path="/admin/user" element={<AdminUser />} />');
  });

  it("links to the operator's contact card, and holds the theme", () => {
    expect(user).toContain("<UserSection />");
    expect(user).toContain("<AppearanceSection />");
    // Branding keeps only what the whole instance shows, and a line to the card.
    expect(branding).toContain("<BrandingSection />");
    expect(branding).not.toContain("AppearanceSection");
    expect(branding).not.toContain("<UserSection />");
    expect(branding).toContain("<OperatorCardLink />");
  });

  // The working animation's switch moved to Chat settings › All chats › Display on 2026-11-13, with the other
  // settings for every chat (chat-settings-all-chats.test.tsx); one home, so none is left here.
  it("no longer holds the working animation's switch", () => {
    expect(user).not.toContain("WorkingAnimation");
  });

  // The old path is in the platform skills and in links agents have already
  // written into live transcripts, so it has to keep landing somewhere.
  it("redirects the old tab path rather than 404ing", () => {
    expect(app).toMatch(
      /<Route path="\/admin\/branding\/user" element=\{<Navigate to="\/admin\/user" replace \/>\} \/>/,
    );
  });
});

describe("Admin > Branding", () => {
  it("has no tab strip left, having one view", () => {
    expect(branding).not.toContain("ResponsiveTabHeader");
    expect(branding).not.toContain("brandingTabForPath");
  });

  it("still sits under Installation on its own route", () => {
    const row = instanceChildren().find((child) => child.to === "/admin/branding");
    expect(row?.label).toBe("Branding");
  });
});
