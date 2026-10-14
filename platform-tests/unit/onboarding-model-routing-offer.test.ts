import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const bootstrap = readFileSync(
  join(__dirname, "../../ops/deploy/templates/BOOTSTRAP.md"),
  "utf-8",
);
const firstRunGuide = readFileSync(
  join(__dirname, "../../runtime/assets/skill-data/first-run-guide/SKILL.md"),
  "utf-8",
);
const finishSection = bootstrap.split("## Stage 2: save and open the full site")[1] ?? "";
const routingOffer =
  "It's a good idea to assign certain models to certain tasks. It speeds things up and saves tokens. Would you like me to do that now?";
const operatorChoice =
  "Now that's sorted, would you like to tell me a bit about yourself first, or about your business?";

describe("post-onboarding model routing offer", () => {
  it("records completion before any hand-off message can end the turn", () => {
    const completionCall = finishSection.indexOf('onboarding_complete(name:');
    const firstClosingMessage = finishSection.indexOf('> "Right, you\'re in.');

    expect(completionCall).toBeGreaterThan(-1);
    expect(firstClosingMessage).toBeGreaterThan(completionCall);
    expect(finishSection).not.toContain("give me one second and I'll open the site up for you");
  });

  it("offers routing immediately after the full-app navigation", () => {
    const completionCall = finishSection.indexOf('onboarding_complete(name:');
    const workflowLoad = finishSection.indexOf(
      '`skills_load({ skills: ["config-routing", "first-run-guide"], persistent: true })`',
    );
    const navigationCall = finishSection.indexOf('panel_command(command: "page.navigate"');
    const offer = finishSection.indexOf(routingOffer);

    expect(workflowLoad).toBeGreaterThan(completionCall);
    expect(navigationCall).toBeGreaterThan(workflowLoad);
    expect(offer).toBeGreaterThan(navigationCall);
  });

  it("pins the workflows but defers model tools until routing is accepted", () => {
    expect(finishSection).toContain(
      '`skills_load({ skills: ["config-routing", "first-run-guide"], persistent: true })`',
    );
    expect(finishSection).toContain("Do not load model tools yet");
    expect(firstRunGuide).toContain("load the `models-providers` toolset when that workflow needs it");
  });

  it("makes routing an explicit stage before the personal-or-business choice", () => {
    expect(finishSection).toContain(routingOffer);
    expect(firstRunGuide).toContain(operatorChoice);
    expect(firstRunGuide.indexOf("## Stage 3: model routing")).toBeLessThan(
      firstRunGuide.indexOf("## Stage 4: personal or business welcome"),
    );
    expect(firstRunGuide).toContain("Never start Stage 4");
    expect(firstRunGuide).toContain("Stay in Stage 3 until the routes are confirmed and simulated");
    expect(firstRunGuide).toContain("preserve its approval boundaries");
  });

  it("offers a small orientation menu and continues after the routing decision", () => {
    expect(firstRunGuide).toContain("how chats, Projects and agents fit together");
    expect(firstRunGuide).toContain("when a chat, Job or Automation is the right shape for work");
    expect(firstRunGuide).toContain("how Workspaces, memory and search give agents useful context");
    expect(firstRunGuide).toContain("When accepted routing is complete, move directly to Stage 4");
    expect(firstRunGuide).toContain("offer no more than three topics at once");
    expect(firstRunGuide).toContain("Use `player-one-system` as the platform map");
  });
});
