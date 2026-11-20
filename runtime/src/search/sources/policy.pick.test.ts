import { describe, expect, it } from "vitest";
import type { ContextSource } from "../../context-sources/service.js";
import type { ConnectedMemorySpace } from "../../memory-space-registry/registry.js";
import { withoutUnpicked as withoutUnpickedIn } from "./policy.js";

/** The memories connected from an account, as the one registry of memory spaces holds them, by their index record. */
const connected: ConnectedMemorySpace[] = [];

function source(
  id: string,
  account?: string,
  extra: Partial<Pick<ConnectedMemorySpace, "held" | "yes">> = {},
): ContextSource {
  if (account) {
    connected.push({
      kind: "connected",
      id: `registry-${id}`,
      provider: "fold-cloud",
      spaceId: id,
      title: id,
      account,
      indexSource: id,
      ...extra,
    });
  }
  return { id, type: "fold", name: id, description: null, config: { slug: id }, createdAt: "", updatedAt: "" };
}

function withoutUnpicked(
  sources: readonly ContextSource[],
  named: readonly string[] | undefined,
  readPlaces: () => ReadonlyMap<string, string>,
) {
  return withoutUnpickedIn(sources, named, readPlaces, connected);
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

describe("the yes a space needs before it is used by itself (decision 15)", () => {
  it("is the migration's card for a space the operator migrated, on an account still only when picked", () => {
    const result = withoutUnpicked([source("moved", "fold-cloud:paying", { yes: "migrated" })], undefined, places);
    expect(result.kept.map((entry) => entry.id)).toEqual(["moved"]);
    expect(result.waitingForPick).toEqual([]);
  });

  it("is none for a space someone else pays for", () => {
    const shared = source("shared", "fold-cloud:paying", { held: { level: "contribute", payer: "other" } });
    expect(withoutUnpicked([shared], undefined, places).kept.map((entry) => entry.id)).toEqual(["shared"]);
  });

  it("is still the account's switch for a space the operator's own organisation pays for", () => {
    const own = source("own-space", "fold-cloud:paying", { held: { level: "admin", payer: "you" } });
    expect(withoutUnpicked([own], undefined, places).waitingForPick).toEqual(["own-space"]);
  });

  it("does not stand in for an account that cannot be read", () => {
    const lost = source("lost-moved", "fold-cloud:gone", { yes: "migrated" });
    expect(withoutUnpicked([lost], undefined, places).waitingForPick).toEqual(["lost-moved"]);
  });
});
