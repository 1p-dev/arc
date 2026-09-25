/**
 * The background jobs that ask for a need without saying so: the router reads
 * their need from their surface or scope. The operator ruled each one
 * (2026-09-25: "fold -cheap, titles cheap, summaries cheap").
 */
import { describe, expect, it } from "vitest";
import { AUTO_TITLE_ROUTING_SCOPE, BUILT_IN_NEEDS, builtInNeed, SUMMARISE_FILE_ROUTING_SCOPE } from "./needs.js";

describe("the built-in needs", () => {
  it("give Fold, chat titles and summarise_file's summaries the cheap model", () => {
    expect(builtInNeed({ surface: "fold" })).toBe("cheap");
    expect(builtInNeed({ scope: AUTO_TITLE_ROUTING_SCOPE })).toBe("cheap");
    expect(builtInNeed({ scope: SUMMARISE_FILE_ROUTING_SCOPE })).toBe("cheap");
    expect(builtInNeed({ surface: " FOLD " })).toBe("cheap");
    expect(BUILT_IN_NEEDS).toHaveLength(3);
  });

  it("name nothing for any other run", () => {
    for (const ctx of [{}, { surface: "ui" }, { surface: "api", scope: "coding" }, { scope: "telephony" }]) {
      expect(builtInNeed(ctx)).toBeUndefined();
    }
  });
});
