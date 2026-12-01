import { describe, expect, it } from "vitest";
import { HARNESS_IDS, harnessDefinitionOf, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { harnessSignIn, harnessSignIns } from "./sign-in.js";

/**
 * One sign-in and usage hook per harness on the person's own sign-in (structure review A-1126-38, S1): exactly the
 * harnesses whose login is `own-sign-in-on-machine` have one, and its account's provider is the definition's
 * `login.provider`, never one written in the hook.
 */
describe("a harness's sign-in hook", () => {
  it("exists for exactly the harnesses on their own sign-in", () => {
    expect(HARNESS_IDS.filter((id) => harnessSignIn(id) !== undefined)).toEqual(
      HARNESS_IDS.filter((id) => harnessRunsOnOwnSignIn(id)),
    );
    expect(harnessSignIns().map(([id]) => id)).toEqual(HARNESS_IDS.filter((id) => harnessRunsOnOwnSignIn(id)));
  });

  it("keeps its account under the definition's login.provider", () => {
    for (const [id, hook] of harnessSignIns()) {
      const def = harnessDefinitionOf(id);
      expect(def).toBeDefined();
      const login = def!.login;
      expect(login.kind).toBe("own-sign-in-on-machine");
      expect(hook.provider).toBe(login.provider);
    }
  });

  it("is found however the routing name is cased, and is none for any other name", () => {
    expect(harnessSignIn(" Antigravity ")).toBe(harnessSignIn("antigravity"));
    expect(harnessSignIn("gemini")).toBeUndefined();
    expect(harnessSignIn(undefined)).toBeUndefined();
  });
});
