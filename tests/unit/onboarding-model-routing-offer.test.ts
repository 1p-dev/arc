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
const operatorChoice =
  "Right, you're in. Would you like to tell me a bit about yourself first, or about your business?";

describe("post-onboarding model routing offer", () => {
  it("asks the operator choice only after the full-app navigation", () => {
    expect(finishSection.indexOf('panel_command(command: "page.navigate"')).toBeGreaterThan(-1);
    expect(finishSection.indexOf(operatorChoice)).toBeGreaterThan(
      finishSection.indexOf('panel_command(command: "page.navigate"'),
    );
  });

  it("pins the workflows but defers model tools until routing is accepted", () => {
    expect(finishSection).toContain(
      '`skills_load({ skills: ["config-routing", "first-run-guide"], persistent: true })`',
    );
    expect(finishSection).toContain("Do not load model tools yet");
    expect(finishSection).toContain("loads the model tools only if the operator accepts");
  });

  it("keeps the operator choice and routing consent as separate questions", () => {
    expect(finishSection).toContain(operatorChoice);
    expect(firstRunGuide).toContain(routingOffer);
    expect(firstRunGuide).toContain("Do not combine the operator choice and routing offer");
    expect(firstRunGuide).toContain("preserve its approval boundaries");
  });

  it("offers a small orientation menu and continues after the routing decision", () => {
    expect(firstRunGuide).toContain("how chats, Projects and agents fit together");
    expect(firstRunGuide).toContain("when a chat, Job or Automation is the right shape for work");
    expect(firstRunGuide).toContain("how Workspaces, memory and search give agents useful context");
    expect(firstRunGuide).toContain("Once the routes are confirmed and simulated, return here");
    expect(firstRunGuide).toContain("Return to the personal or business direction they chose");
    expect(firstRunGuide).toContain("offer no more than three topics at once");
    expect(firstRunGuide).toContain("Use `easy-system` as the platform map");
  });
});
