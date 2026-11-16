import { describe, expect, it } from "vitest";
import type { ContextSource } from "../../context-sources/service.js";
import { withoutUnpicked } from "./policy.js";

function source(id: string, account?: string): ContextSource {
  return {
    id,
    type: "fold",
    name: id,
    description: null,
    config: account ? { slug: id, memory: { account, everyProject: false, access: "use" } } : { slug: id },
    createdAt: "",
    updatedAt: "",
  };
}

const places = () =>
  new Map([
    ["fold-cloud:paying", "when-picked"],
    ["fold-cloud:yes", "automatic"],
  ]);

describe("a memory on an account set to only when you pick it", () => {
  it("is left out of a search that does not name it, and said to be waiting for a pick", () => {
    const result = withoutUnpicked(
      [source("own"), source("paid", "fold-cloud:paying"), source("auto", "fold-cloud:yes")],
      undefined,
      places,
    );
    expect(result.kept.map((entry) => entry.id)).toEqual(["own", "auto"]);
    expect(result.waitingForPick).toEqual(["paid"]);
    expect([...result.picked]).toEqual([]);
  });

  it("is searched when the call names it, as a pick", () => {
    const result = withoutUnpicked([source("paid", "fold-cloud:paying")], ["paid"], places);
    expect(result.kept.map((entry) => entry.id)).toEqual(["paid"]);
    expect([...result.picked]).toEqual(["paid"]);
  });

  it("treats a memory whose account cannot be read as one to pick, so nothing bills by surprise", () => {
    const result = withoutUnpicked([source("lost", "fold-cloud:gone")], undefined, places);
    expect(result.kept).toEqual([]);
    expect(result.waitingForPick).toEqual(["lost"]);
  });

  it("reads no account when no source comes from one", () => {
    const result = withoutUnpicked([source("a"), source("b")], undefined, () => {
      throw new Error("no account should be read");
    });
    expect(result.kept).toHaveLength(2);
  });
});
