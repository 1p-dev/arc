import { describe, expect, it } from "vitest";

import { planReorder, type AccountListRow } from "@/lib/providerAccountLists";

const row = (id: string): AccountListRow => ({ id, provider: id.split(":")[0] });

// The Accounts page's one list of accounts, in the order the runtime reads
// them: a move writes the accounts' order or the providers' order, nothing else.
describe("a move in the list of accounts", () => {
  it("onto another account of the same provider reorders that provider's accounts", () => {
    const three = [row("anthropic:a"), row("anthropic:b"), row("anthropic:c")];
    expect(planReorder(three, three, 1, 0)).toEqual({
      kind: "accounts",
      provider: "anthropic",
      order: ["anthropic:b", "anthropic:a", "anthropic:c"],
    });
    expect(planReorder(three, three, 0, 2)).toEqual({
      kind: "accounts",
      provider: "anthropic",
      order: ["anthropic:b", "anthropic:c", "anthropic:a"],
    });
  });

  it("onto an account of another provider moves the whole provider there", () => {
    const three = [row("a:1"), row("b:1"), row("c:1")];
    expect(planReorder(three, three, 2, 0)).toEqual({ kind: "providers", order: ["c", "a", "b"] });
    expect(planReorder(three, three, 0, 2)).toEqual({ kind: "providers", order: ["b", "c", "a"] });
  });

  it("moves a provider's accounts together when one of them is dragged onto another provider", () => {
    const flat = [row("anthropic:max"), row("anthropic:key"), row("openai:key")];
    expect(planReorder(flat, flat, 1, 2)).toEqual({ kind: "providers", order: ["openai", "anthropic"] });
  });

  it("writes nothing for a move onto itself or a row that is not there", () => {
    const flat = [row("a:1"), row("b:1")];
    expect(planReorder(flat, flat, 1, 1)).toBeNull();
    expect(planReorder(flat, flat, 5, 0)).toBeNull();
  });

  it("writes accountOrder.cliproxy, never providerOrder, when dragging a router account within the router's run", () => {
    const flat = [
      row("anthropic:work"),
      row("cliproxy:a1"),
      row("cliproxy:a2"),
      row("cliproxy:a3"),
      row("cliproxy:a4"),
      row("cliproxy:a5"),
      row("cliproxy:a6"),
      row("cliproxy:default"),
      row("openai:key"),
    ];
    // Moving a4 up to a1 reorders only cliproxy's accounts.
    expect(planReorder(flat, flat, 4, 1)).toEqual({
      kind: "accounts",
      provider: "cliproxy",
      order: [
        "cliproxy:a4",
        "cliproxy:a1",
        "cliproxy:a2",
        "cliproxy:a3",
        "cliproxy:a5",
        "cliproxy:a6",
        "cliproxy:default",
      ],
    });
    // Moving a1 down to a3 reorders only cliproxy's accounts.
    expect(planReorder(flat, flat, 1, 3)).toEqual({
      kind: "accounts",
      provider: "cliproxy",
      order: [
        "cliproxy:a2",
        "cliproxy:a3",
        "cliproxy:a1",
        "cliproxy:a4",
        "cliproxy:a5",
        "cliproxy:a6",
        "cliproxy:default",
      ],
    });
  });
});
