import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const bootstrap = readFileSync(
  join(__dirname, "../../deploy/templates/BOOTSTRAP.md"),
  "utf-8",
);
const firstRunGuide = readFileSync(
  join(__dirname, "../../plugin/skill-data/first-run-guide/SKILL.md"),
  "utf-8",
);
const finishSection = bootstrap.split("## Finish and hand off")[1] ?? "";
const routingOffer =
  "It's a good idea to assign certain models to certain tasks. It speeds things up and saves tokens. Would you like me to do that now?";

describe("post-onboarding model routing offer", () => {
  it("offers routing only after the full-app navigation", () => {
    expect(finishSection.indexOf('panel_command(command: "page.navigate"')).toBeGreaterThan(-1);
    expect(finishSection.indexOf(routingOffer)).toBeGreaterThan(
      finishSection.indexOf('panel_command(command: "page.navigate"'),
    );
  });

  it("pins the routing and first-run workflows in the retained onboarding chat", () => {
    expect(finishSection).toContain(
      '`skills_load({ skills: ["config-routing", "first-run-guide"], persistent: true })`',
    );
    expect(finishSection).toContain("`tools_load` the **`models-providers`** toolset");
    expect(finishSection).toContain("stay attached to this retained chat");
  });

  it("waits for consent and keeps per-token spending separately gated", () => {
    expect(finishSection).toContain(routingOffer);
    expect(finishSection).toContain("Do not begin changing routes until they answer");
    expect(finishSection).toContain("not permission for unapproved per-token spending");
  });

  it("offers a small orientation menu and continues after the routing decision", () => {
    expect(finishSection).toContain("how chats and Projects fit together");
    expect(finishSection).toContain("when agents and Jobs are useful");
    expect(finishSection).toContain("how Easy remembers things and uses Workspaces");
    expect(firstRunGuide).toContain("Once the routes are confirmed and simulated, return here");
    expect(firstRunGuide).toContain("offer no more than three topics at once");
    expect(firstRunGuide).toContain("Use `easy-system` as the platform map");
  });
});
