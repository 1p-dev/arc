import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { SKILL_DESCRIPTION_MAX_CHARS } from "../../runtime/src/agents/skills/skill-description-limit.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("bug-report skill", () => {
  it("keeps a body the operator wrote or approved out of the template", async () => {
    const skill = await readFile(
      path.join(repoRoot, "runtime", "assets", "skills", "bug-report", "SKILL.md"),
      "utf8",
    );

    // The rule itself: their text is the message, and it goes as it stands.
    expect(skill).toContain("A report the operator wrote or approved is filed as written");
    expect(skill).toContain("That text is the `message`");
    expect(skill).toContain("File it exactly as it stands");
    // Named because the template has no slot for them, which is how they got dropped.
    expect(skill).toContain("such as a severity line, numbered points or their own title line");
    // The template owns the other branch only.
    expect(skill).toContain(
      "Compose the body from the template below when the operator described the problem in conversation",
    );
    // What the ticket needs is added around their text, never woven through it.
    expect(skill).toContain("never inside it");
    // Privacy screening still runs over words the agent did not write.
    expect(skill).toContain("The privacy rule still applies to text you did not write");
    expect(skill).toContain("Their words change only when they say so");
    // The submit gate re-checks it, so a rewrite cannot slip through at the end.
    expect(skill).toContain("confirm that the message carries their text unchanged");

    // The description is search keywords and a load decision only (operator
    // ruling 2026-09-16); the rule lives in the body, which is what the agent
    // reads once the skill is loaded.
    // The description is the skill's one text since 2026-11-08 (no summary
    // beside it), and the judge reads it whole up to its limit.
    const description = /^description:\s*(.*)$/m.exec(skill.slice(0, skill.indexOf("\n---", 4)))?.[1] ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX_CHARS);
  });
});
