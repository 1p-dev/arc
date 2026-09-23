import { describe, expect, it } from "vitest";

import { bootstrapSectionsFor } from "@/lib/promptBootstrapSections";

/**
 * The file switches on an agent's prompt tab come from the runtime's inspect
 * answer, never from the keys a saved prompt config holds. The runtime's
 * toggleable bootstrap files no longer include USER.md (the operator card's
 * notes replaced it), but saved configs keep `"USER.md": true`, which nothing
 * reads: it must not come back as a dead switch.
 */

const section = (name: string, kind: "bootstrap" | "custom" | "plugin", enabled = true) => ({
  name,
  kind,
  chars: 100,
  tokens: 25,
  enabled,
  content: `# ${name}`,
});

// What the runtime's inspect answer lists: its toggleable files that exist, a custom file and a plugin section.
const INSPECT = [
  section("ROLE.md", "bootstrap"),
  section("AGENTS.md", "bootstrap"),
  section("notes/extra.md", "custom"),
  section("job-context", "plugin"),
];

describe("the prompt tab's file switches", () => {
  it("shows no switch for a stored key the runtime does not list, such as USER.md", () => {
    const shown = bootstrapSectionsFor(INSPECT, {
      standard: { "USER.md": true, "ROLE.md": true, "AGENTS.md": false },
      custom: [{ path: "notes/extra.md", enabled: true }],
    });
    // The property first: the dead key is not a switch.
    expect(shown.map((s) => s.name)).not.toContain("USER.md");
    expect(shown.map((s) => s.name)).toEqual(["ROLE.md", "AGENTS.md", "notes/extra.md"]);
    // The listed ones still take the saved state.
    expect(shown.find((s) => s.name === "AGENTS.md")?.enabled).toBe(false);
    expect(shown.find((s) => s.name === "ROLE.md")?.enabled).toBe(true);
  });

  it("drops a custom file the draft no longer holds, and shows the listed files before a draft is read", () => {
    expect(bootstrapSectionsFor(INSPECT, { standard: {}, custom: [] }).map((s) => s.name)).toEqual(["ROLE.md", "AGENTS.md"]);
    expect(bootstrapSectionsFor(INSPECT, undefined).map((s) => s.name)).toEqual(["ROLE.md", "AGENTS.md", "notes/extra.md"]);
  });
});
