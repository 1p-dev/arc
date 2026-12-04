import { describe, expect, it } from "vitest";
import { dropRouterPrefixedCopies, routerPrefixedCopyBase } from "./src/router-prefixed-ids.js";

// Router full integration, S4: a CLIProxyAPI router lists every model again per prefixed account (`a1/<id>`, with
// force-model-prefix off the plain ids stay). The pooled list keeps one row per model.

describe("a router's per-account prefixed copies", () => {
  it("drops `<prefix>/<id>` when the plain id is listed too, keeping order", () => {
    const rows = [
      { id: "claude-opus-5-5" },
      { id: "a1/claude-opus-5-5" },
      { id: "gpt-6-sol" },
      { id: "a2/gpt-6-sol" },
      { id: "team-a/claude-opus-5-5" },
    ];
    expect(dropRouterPrefixedCopies(rows).map((row) => row.id)).toEqual(["claude-opus-5-5", "gpt-6-sol"]);
  });

  it("keeps an id reached only under a slash, and anything that isn't a one-word prefix", () => {
    const rows = [
      { id: "meta-llama/Llama-3.1-70B-Instruct" },
      { id: "a1/b2/claude-opus-5-5" },
      { id: "/claude-opus-5-5" },
      { id: "a 1/claude-opus-5-5" },
      { id: "claude-opus-5-5" },
    ];
    expect(dropRouterPrefixedCopies(rows).map((row) => row.id)).toEqual([
      "meta-llama/Llama-3.1-70B-Instruct",
      "a1/b2/claude-opus-5-5",
      "/claude-opus-5-5",
      "a 1/claude-opus-5-5",
      "claude-opus-5-5",
    ]);
    expect(routerPrefixedCopyBase("a1/claude-opus-5-5", new Set(["claude-opus-5-5"]))).toBe("claude-opus-5-5");
    expect(routerPrefixedCopyBase("a1/claude-opus-5-5", new Set())).toBeUndefined();
  });
});
