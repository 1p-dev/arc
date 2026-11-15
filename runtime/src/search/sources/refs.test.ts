import { describe, expect, it } from "vitest";
import type { ContextSource } from "../../context-sources/service.js";
import { foldSourceRef, foldSourceRefs, sourceIdsForNames } from "./refs.js";

function source(id: string, slug: string, type = "fold"): ContextSource {
  return { id, type, name: slug, description: null, config: { slug }, createdAt: "", updatedAt: "" } as ContextSource;
}

const instanceProject = source("fold:player-one", "player-one");
const space = source("manual-fold:1c2cb132", "docs-vgeipx2t");

describe("the name a search shows a Fold source by", () => {
  it("is the tag its rows carry, for a source kept under an id of its own", () => {
    expect(foldSourceRef(space, [instanceProject, space])).toBe("fold:docs-vgeipx2t");
    expect(foldSourceRef(instanceProject, [instanceProject, space])).toBe("fold:player-one");
  });

  it("is the source id when another source answers to the same tag", () => {
    const copy = source("manual-fold:9f00", "docs-vgeipx2t");
    expect(foldSourceRef(space, [space, copy])).toBe("manual-fold:1c2cb132");
    const shadow = source("manual-fold:77aa", "player-one");
    expect(foldSourceRef(shadow, [instanceProject, shadow])).toBe("manual-fold:77aa");
    // The source whose id is the tag keeps it.
    expect(foldSourceRef(instanceProject, [instanceProject, shadow])).toBe("fold:player-one");
  });

  it("is listed for Fold sources only", () => {
    expect([...foldSourceRefs([space, source("skills", "skills", "catalogue")])]).toEqual([
      ["manual-fold:1c2cb132", "fold:docs-vgeipx2t"],
    ]);
  });
});

describe("the source ids the names in `sources` mean", () => {
  const registered = [instanceProject, space];

  it("takes a source id or the tag, and gives the id", () => {
    expect(sourceIdsForNames(["fold:docs-vgeipx2t"], registered)).toEqual(["manual-fold:1c2cb132"]);
    expect(sourceIdsForNames(["manual-fold:1c2cb132"], registered)).toEqual(["manual-fold:1c2cb132"]);
    expect(sourceIdsForNames(["fold:player-one"], registered)).toEqual(["fold:player-one"]);
  });

  it("names each source once, however many ways the call named it", () => {
    expect(sourceIdsForNames(["fold:docs-vgeipx2t", "manual-fold:1c2cb132"], registered)).toEqual([
      "manual-fold:1c2cb132",
    ]);
  });

  it("lets a source id win over a tag that is the same string", () => {
    const shadow = source("manual-fold:77aa", "player-one");
    expect(sourceIdsForNames(["fold:player-one"], [instanceProject, shadow])).toEqual(["fold:player-one"]);
  });

  it("means every source that carries a shared tag", () => {
    const copy = source("manual-fold:9f00", "docs-vgeipx2t");
    expect(sourceIdsForNames(["fold:docs-vgeipx2t"], [space, copy])).toEqual([
      "manual-fold:1c2cb132",
      "manual-fold:9f00",
    ]);
  });

  it("passes on a name nothing answers to, for the policy to refuse", () => {
    expect(sourceIdsForNames(["fold:nothing-here"], registered)).toEqual(["fold:nothing-here"]);
  });
});
