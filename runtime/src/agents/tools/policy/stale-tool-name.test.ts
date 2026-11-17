import { describe, expect, it } from "vitest";
import {
  classifyStaleToolName,
  findToolNameInResolvedPolicy,
  findToolNameInStoredPolicy,
  removeToolNameFromResolvedPolicy,
  removeToolNameFromStoredPolicy,
  RENAMED_TOOL_ALIASES,
  renamedToolName,
  type ResolvedToolPolicy,
} from "./stale-tool-name.js";

/** A name no tool and no rename knows: a plain removal. */
const STALE = "zz_stale_tool";

/**
 * #658: a tool rename leaves the old name in per-agent policy lists. These pin
 * the half that decides "the name is in this list" and "the name is out and
 * nothing else moved" -- the property the operator is actually buying, since a
 * bulk edit across every agent is only safe if it is provably surgical.
 */
describe("stale tool name: finding it", () => {
  it("names every resolved list that carries it, and nothing else", () => {
    const tools: ResolvedToolPolicy = {
      profile: "coding",
      alsoAllow: ["hosting", "host_site", "web_search"],
      deny: ["host_site"],
      sandbox: { tools: { allow: ["read", "host_site"], deny: ["serve_file"] } },
    };
    expect(findToolNameInResolvedPolicy(tools, "host_site")).toEqual(["alsoAllow", "deny", "sandbox.allow"]);
    expect(findToolNameInResolvedPolicy(tools, "hosting")).toEqual(["alsoAllow"]);
    expect(findToolNameInResolvedPolicy(tools, "serve_file")).toEqual(["sandbox.deny"]);
  });

  it("finds nothing in a policy that does not carry it", () => {
    expect(findToolNameInResolvedPolicy({ profile: "coding", alsoAllow: ["hosting"] }, "host_site")).toEqual([]);
    expect(findToolNameInResolvedPolicy(undefined, "host_site")).toEqual([]);
    expect(findToolNameInResolvedPolicy({ alsoAllow: ["hosting"] }, "   ")).toEqual([]);
  });

  it("matches a hand-edited spelling but never a different tool", () => {
    const tools: ResolvedToolPolicy = { alsoAllow: ["  Host_Site  ", "hosting_admin"] };
    expect(findToolNameInResolvedPolicy(tools, "host_site")).toEqual(["alsoAllow"]);
    expect(findToolNameInResolvedPolicy(tools, "hosting")).toEqual([]);
    // The oc_ prefix is a real part of a policy entry, not noise: removing
    // `gateway` must not take `oc_gateway`, which is a different grant.
    expect(findToolNameInResolvedPolicy({ alsoAllow: ["oc_gateway"] }, "gateway")).toEqual([]);
  });

  it("names the stored override lists that carry it", () => {
    expect(findToolNameInStoredPolicy({ alsoAllow: ["host_site"], deny: [] }, "host_site")).toEqual(["alsoAllow"]);
    expect(findToolNameInStoredPolicy({ alsoAllow: [], deny: ["host_site"] }, "host_site")).toEqual(["deny"]);
    expect(findToolNameInStoredPolicy(null, "host_site")).toEqual([]);
  });
});

describe("stale tool name: removing it", () => {
  it("removes only that name and leaves every other entry byte-identical", () => {
    const tools: ResolvedToolPolicy = {
      profile: "coding",
      alsoAllow: ["web_search", STALE, "hosting", "read"],
      deny: ["exec", STALE],
      sandbox: { tools: { allow: ["read", STALE, "write"], deny: ["serve_file"] } },
    };
    const { tools: next, removedFrom } = removeToolNameFromResolvedPolicy(tools, STALE);
    expect(removedFrom).toEqual(["alsoAllow", "deny", "sandbox.allow"]);
    expect(next).toEqual({
      profile: "coding",
      alsoAllow: ["web_search", "hosting", "read"],
      deny: ["exec"],
      sandbox: { tools: { allow: ["read", "write"], deny: ["serve_file"] } },
    });
    // Order is preserved, not re-sorted: the sweep's own writer sorts, and a
    // reorder here would show as a diff on every agent the purge touched.
    expect(next.alsoAllow).toEqual(["web_search", "hosting", "read"]);
    // The input is not mutated: the caller compares before and after.
    expect(tools.alsoAllow).toEqual(["web_search", STALE, "hosting", "read"]);
  });

  it("writes a retired spelling as the current name, so a deny keeps denying the tool", () => {
    // An entry under the former name means the tool (TOOL_NAME_ALIASES): a
    // plain removal from `deny` handed `hosting` back to the agent.
    const tools: ResolvedToolPolicy = {
      profile: "coding",
      alsoAllow: ["web_search", "host_site", "hosting", "read"],
      deny: ["exec", "host_site", "write"],
      sandbox: { tools: { allow: ["read", "host_site"], deny: ["serve_file"] } },
    };
    const { tools: next, removedFrom } = removeToolNameFromResolvedPolicy(tools, "host_site");
    expect(removedFrom).toEqual(["alsoAllow", "deny", "sandbox.allow"]);
    expect(next).toEqual({
      profile: "coding",
      // Already named under its current name: the old entry just goes.
      alsoAllow: ["web_search", "hosting", "read"],
      // In its place, not re-sorted.
      deny: ["exec", "hosting", "write"],
      sandbox: { tools: { allow: ["read", "hosting"], deny: ["serve_file"] } },
    });
    const { stored } = removeToolNameFromStoredPolicy(
      { alsoAllow: [], deny: ["Host_Site ", "host_site"] },
      "host_site",
    );
    expect(stored).toEqual({ alsoAllow: [], deny: ["hosting"] });
  });

  it("drops a list the removal empties rather than leaving it empty", () => {
    const { tools: next } = removeToolNameFromResolvedPolicy(
      { profile: "coding", alsoAllow: [STALE], deny: [STALE] },
      STALE,
    );
    expect(next).toEqual({ profile: "coding" });
    expect("alsoAllow" in next).toBe(false);
    expect("deny" in next).toBe(false);
  });

  it("keeps sandbox.tools when a sandbox list empties", () => {
    const { tools: next } = removeToolNameFromResolvedPolicy(
      { allow: ["read"], sandbox: { tools: { allow: [STALE], deny: ["serve_file"] } } },
      STALE,
    );
    expect(next.sandbox).toEqual({ tools: { deny: ["serve_file"] } });
  });

  it("returns the same object when the name is absent", () => {
    const tools: ResolvedToolPolicy = { profile: "coding", alsoAllow: ["hosting"] };
    const result = removeToolNameFromResolvedPolicy(tools, "host_site");
    expect(result.removedFrom).toEqual([]);
    expect(result.tools).toBe(tools);
  });

  it("removes it from a stored override and normalises both lists", () => {
    const { stored, removedFrom } = removeToolNameFromStoredPolicy(
      { alsoAllow: [STALE, "hosting"], deny: [STALE] },
      STALE,
    );
    expect(removedFrom).toEqual(["alsoAllow", "deny"]);
    expect(stored).toEqual({ alsoAllow: ["hosting"], deny: [] });
  });
});

describe("stale tool name: what kind of name it is", () => {
  const registered = new Set(["hosting", "oc_browser", "gateway", "web_search"]);

  it("calls a live tool registered", () => {
    expect(classifyStaleToolName("hosting", registered)).toEqual({ classification: "registered" });
  });

  it("calls the former spelling of a live tool an alias and names the tool", () => {
    expect(classifyStaleToolName("host_site", registered)).toEqual({
      classification: "alias",
      aliasOf: "hosting",
    });
  });

  it("calls anything else unknown", () => {
    expect(classifyStaleToolName("zz_no_such_tool", registered)).toEqual({ classification: "unknown" });
    // `browser` and `oc_gateway` register nothing either, but the group
    // templates still name them on purpose, so they are not advertised to the
    // operator as a finished rename.
    expect(classifyStaleToolName("browser", registered)).toEqual({ classification: "unknown" });
    expect(classifyStaleToolName("oc_gateway", registered)).toEqual({ classification: "unknown" });
  });

  it("does not claim a name is stale while a tool of that name is registered", () => {
    // A rename can go the other way: if `host_site` were registered again, the
    // alias table must not talk an operator into deleting a live grant.
    expect(classifyStaleToolName("host_site", new Set(["host_site"]))).toEqual({
      classification: "registered",
    });
  });

  it("reads only its own entries as renames, never an inherited key", () => {
    expect(classifyStaleToolName("constructor", registered)).toEqual({ classification: "unknown" });
    expect(renamedToolName("constructor")).toBeUndefined();
    expect(renamedToolName("__proto__")).toBeUndefined();
    expect(renamedToolName(" Judge ")).toBe("decide");
  });

  it("reads the oc_ form of a retired name as the same tool, and removing it never hands a deny back", () => {
    // The construction filter reads `oc_host_site` as `host_site`, so a deny of
    // it denies `hosting`; taking it out as dead weight would hand `hosting` back.
    expect(renamedToolName("oc_host_site")).toBe("hosting");
    expect(renamedToolName(" OC_Judge ")).toBe("decide");
    expect(classifyStaleToolName("oc_host_site", registered)).toEqual({ classification: "alias", aliasOf: "hosting" });
    // An `oc_` name that is no retired name is not one.
    expect(renamedToolName("oc_gateway")).toBeUndefined();
    expect(renamedToolName("oc_constructor")).toBeUndefined();

    const { stored } = removeToolNameFromStoredPolicy({ alsoAllow: [], deny: ["oc_host_site"] }, "oc_host_site");
    expect(stored).toEqual({ alsoAllow: [], deny: ["hosting"] });
  });

  it("keeps every alias pointing at a different name", () => {
    for (const [from, to] of Object.entries(RENAMED_TOOL_ALIASES)) {
      expect(from).not.toBe(to);
      expect(from).toBe(from.trim().toLowerCase());
    }
  });
});
