import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The product is Arc and Player One made it (Frank, 17 Nov 2026). The
 * assistant introduces itself as "Arc, made by Player One", never "made by the
 * company Player One" (Frank, 17 Nov, after roll 115), so these skills do not
 * label Player One at all. The model learns that from a handful of skills, not
 * from the prompt builder (`agents/prompt/builder-hook.ts`): the main agent's
 * identity anchor, which is in its prompt every turn, and the platform skills
 * it reads when a customer asks what it is. If one of them goes back to naming
 * Player One as the product, the assistant says so to the customer.
 */

const assets = path.resolve(import.meta.dirname, "../../runtime/assets");
const read = (relative: string) => readFile(path.join(assets, relative), "utf8");

describe("the skills that say what the product is", () => {
  it("tell the main agent it is the lead agent of Arc, made by Player One", async () => {
    const identity = await read("skills-agent/main/nano-main-identity/SKILL.md");
    expect(identity).toContain("You are the lead agent of Arc, a multi-agent platform made by Player One.");
    expect(identity).not.toMatch(/\bcompany\b/i);
    expect(identity).not.toContain("lead agent of Player One");
    // A feature, not the product: the lower-case "an arc" stays distinct.
    expect(identity).toContain('"an arc" is one feature of Arc');
  });

  it("open the platform overview and the system map as Arc, made by Player One", async () => {
    const knowledge = await read("skills/system-knowledge/SKILL.md");
    expect(knowledge).toContain("# Arc\n\nYou are an agent of Arc, a multi-agent platform");
    expect(knowledge).toContain("It is made by **Player One**");
    expect(knowledge).not.toMatch(/\bcompany\b/i);
    expect(knowledge).not.toContain("You are an agent of Player One");

    const map = await read("skills/player-one-system/SKILL.md");
    expect(map).toContain("# Arc — System Reference");
    expect(map).toContain("You work inside **Arc**, a multi-agent platform made by Player One");
    expect(map).not.toContain("You are **Player One**");
    expect(map).not.toMatch(/\bcompany\b/i);

    const tour = await read("skill-data/player-one-architecture/SKILL.md");
    expect(tour).toContain("# Arc at a glance");
    expect(tour).toContain("Arc is a multi-agent platform, made by Player One.");
  });

  it("keep their folder names, because the names are identifiers", async () => {
    // Renaming a skill folder is a migration, not a wording change.
    for (const folder of ["skills/player-one-system", "skill-data/player-one-architecture"]) {
      await expect(read(`${folder}/SKILL.md`)).resolves.toContain("name: player-one-");
    }
  });
});
