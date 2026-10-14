import { describe, expect, it } from "vitest";
import { LEGACY_STATE_DIRNAMES } from "../../canon/legacy-names.js";
import { legacyStateDirSpellings } from "./trigger-registry.js";

describe("the paths a trigger id stored before the rename may be a digest of", () => {
  it("spells the moved config home under each old name", () => {
    const moved = "/home/operator/.1p/workspaces/main/flows/subscription-nudge/FLOW.md";
    expect(legacyStateDirSpellings(moved)).toEqual(
      LEGACY_STATE_DIRNAMES.map((name) => `/home/operator/${name}/workspaces/main/flows/subscription-nudge/FLOW.md`),
    );
    // mai's real config home was `.easy` and host.example.com's `.openclaw`: both are tried.
    expect(LEGACY_STATE_DIRNAMES).toEqual([".easy", ".openclaw"]);
  });

  it("offers nothing for a path that never lived under the config home", () => {
    expect(legacyStateDirSpellings("/srv/flows/report/FLOW.md")).toEqual([]);
    // A directory that merely contains the letters is not the config home.
    expect(legacyStateDirSpellings("/home/u/x.1p/flows/a/FLOW.md")).toEqual([]);
  });
});
