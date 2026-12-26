import { describe, expect, it } from "vitest";
import { HARNESS_POOLS_UNREADABLE_REFUSAL } from "./account-pools-unreadable.js";
import { withoutNothingWasStarted } from "./nothing-started.js";

describe("a refusal shown where nobody started anything", () => {
  it("leaves the sentence out at the end and in the middle", () => {
    expect(withoutNothingWasStarted("The pool is empty. Nothing was started.")).toBe("The pool is empty.");
    const shown = withoutNothingWasStarted(HARNESS_POOLS_UNREADABLE_REFUSAL);
    expect(shown).toMatch(/^Could not read the account pool for this session\. If only one project's chats stop, /u);
    expect(shown).not.toContain("Nothing was started");
  });

  it("keeps words that say something else", () => {
    for (const text of ["It is held: nothing was started fresh.", "Nothing was started fresh. It is kept.", ""]) {
      expect(withoutNothingWasStarted(text)).toBe(text);
    }
  });
});
