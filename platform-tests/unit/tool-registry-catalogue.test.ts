import { describe, expect, it } from "vitest";

import { getTool, listTools, recordPluginTool, searchTools } from "../../runtime/src/agents/tools/registry/catalog.js";
import { isOwnerOnlyToolName } from "player-one/plugin-sdk/tool-policy";

/**
 * Chunk 05 characterisation: the tool catalogue's contract, pinned before the
 * module moves to the runtime and kept byte-for-byte after.
 *
 * The catalogue is what `tools_search`, `context_search`'s tool source, the
 * `agent.tools.catalogue` RPC and the not-found classifier read, and its
 * listing order feeds the visibility resolver ("registry order", sorted by
 * name). Three things are pinned here: the built-in mirror as DATA (names
 * and descriptions -- the agent sees these strings in `tools_search`
 * results; owner-only is NOT catalogue data, see the one-source block), the
 * capture contract `recordPluginTool` honours
 * for the boot wrapper, and the search scoring the discovery loop relies on.
 *
 * Fixture names carry the `zz_pin_` prefix so they sort after every real
 * entry and never collide with a registered tool.
 */

describe("tool catalogue: the built-in mirror as data", () => {
  it("advertises exactly the pinned built-in entries and descriptions", () => {
    const mirror = listTools()
      .filter((entry) => entry.source === "player-one")
      .map(({ name, description, label, parameters }) => ({
        name,
        description,
        label: label ?? null,
        parameters: parameters ?? null,
      }));
    expect(mirror).toMatchSnapshot();
  });

  it("carries no owner-only flag; the owner-only built-ins answer through the one source", () => {
    for (const entry of listTools()) {
      expect(entry, entry.name).not.toHaveProperty("ownerOnly");
    }
    const ownerOnly = listTools()
      .filter((entry) => entry.source === "player-one" && isOwnerOnlyToolName(entry.name))
      .map((entry) => entry.name);
    expect(ownerOnly).toEqual([
      "channel_inbound",
      "channel_pairing",
      "connections",
      "gateway",
      "oc_cron",
      "oc_nodes",
      "webhook",
    ]);
  });
});

describe("tool catalogue: recordPluginTool capture contract", () => {
  it("skips a definition with no string name or no string description", () => {
    recordPluginTool({ description: "no name" });
    recordPluginTool({ name: "zz_pin_no_description" });
    recordPluginTool({ name: 42 as unknown as string, description: "numeric name" });
    recordPluginTool({ name: "zz_pin_bad_description", description: 7 as unknown as string });
    expect(getTool("zz_pin_no_description")).toBeUndefined();
    expect(getTool("zz_pin_bad_description")).toBeUndefined();
  });

  it("never records the two legacy teammate transports", () => {
    recordPluginTool({ name: "teammate_message", description: "legacy" });
    recordPluginTool({ name: "teammate_broadcast", description: "legacy" });
    expect(getTool("teammate_message")).toBeUndefined();
    expect(getTool("teammate_broadcast")).toBeUndefined();
  });

  it("captures name, description, parameters and a string label; a strict owner-only flag teaches the one source", () => {
    const parameters = { type: "object", properties: { x: { type: "string" } } };
    recordPluginTool({
      name: "zz_pin_full",
      label: "Pinned tool",
      description: "A captured plugin tool",
      parameters,
      ownerOnly: true,
    });
    expect(getTool("zz_pin_full")).toEqual({
      name: "zz_pin_full",
      label: "Pinned tool",
      description: "A captured plugin tool",
      parameters,
      source: "plugin",
    });
    expect(isOwnerOnlyToolName("zz_pin_full")).toBe(true);

    recordPluginTool({
      name: "zz_pin_loose",
      label: 3 as unknown as string,
      description: "Loose flags",
      ownerOnly: "yes" as unknown as boolean,
    });
    expect(getTool("zz_pin_loose")).toEqual({
      name: "zz_pin_loose",
      label: undefined,
      description: "Loose flags",
      parameters: undefined,
      source: "plugin",
    });
    expect(isOwnerOnlyToolName("zz_pin_loose")).toBe(false);
  });

  it("lets a later registration of the same name replace the earlier one", () => {
    recordPluginTool({ name: "zz_pin_dup", description: "first" });
    recordPluginTool({ name: "zz_pin_dup", description: "second" });
    expect(getTool("zz_pin_dup")).toMatchObject({ description: "second" });
  });
});

describe("tool catalogue: listing and lookup", () => {
  it("lists every entry sorted by name with localeCompare", () => {
    recordPluginTool({ name: "zz_pin_b", description: "b" });
    recordPluginTool({ name: "zz_pin_a", description: "a" });
    const names = listTools().map((entry) => entry.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names.indexOf("zz_pin_a")).toBeLessThan(names.indexOf("zz_pin_b"));
    expect(new Set(names).size).toBe(names.length);
  });

  it("looks a tool up by its exact name only", () => {
    expect(getTool("timer")?.source).toBe("player-one");
    expect(getTool("Timer")).toBeUndefined();
    expect(getTool("")).toBeUndefined();
  });

  it("has no owner-only lookup of its own: the one source answers for registered and unregistered names alike", () => {
    expect(isOwnerOnlyToolName("gateway")).toBe(true);
    expect(isOwnerOnlyToolName("oc_cron")).toBe(true);
    expect(isOwnerOnlyToolName("timer")).toBe(false);
    expect(isOwnerOnlyToolName("zz_pin_full")).toBe(true);
    expect(isOwnerOnlyToolName("zz_pin_never_registered")).toBe(false);
  });
});

describe("tool catalogue: search scoring", () => {
  it("returns the first entries of the sorted listing for an empty query", () => {
    expect(searchTools("")).toEqual(listTools().slice(0, 10));
    expect(searchTools("   ", 3)).toEqual(listTools().slice(0, 3));
  });

  it("ranks an exact name match above a name substring above a description hit", () => {
    recordPluginTool({ name: "zz_pin_alpha", description: "nothing to see" });
    recordPluginTool({ name: "zz_pin_alpha_two", description: "nothing either" });
    recordPluginTool({ name: "zz_pin_beta", description: "mentions zz_pin_alpha in prose" });
    const names = searchTools("zz_pin_alpha", 20).map((entry) => entry.name);
    // exact name 5 + segments "pin" 3 and "alpha" 3 = 11; alpha_two: 6;
    // beta: "pin" 3 + "alpha" in the description 1 = 4. Every other zz_pin_*
    // fixture in this file scores 3 on the shared "pin" segment and trails.
    expect(names.slice(0, 3)).toEqual(["zz_pin_alpha", "zz_pin_alpha_two", "zz_pin_beta"]);
    expect(names.slice(3).every((name) => name.startsWith("zz_pin_"))).toBe(true);
  });

  it("scores each whitespace-separated term independently, case-insensitively", () => {
    const [first] = searchTools("READ file");
    expect(first?.name).toBe("read");
  });

  it("breaks a tie by source (plugin first) and then by name, and honours the limit", () => {
    recordPluginTool({ name: "zz_pin_tie_b", description: "Read file contents" });
    recordPluginTool({ name: "zz_pin_tie_a", description: "Read file contents" });
    const results = searchTools("contents", 10);
    const names = results.map((entry) => entry.name);
    // Every hit scores 1 (a description-only match); the plugin entries come
    // first in name order, then the built-ins whose descriptions say "contents".
    expect(names.slice(0, 2)).toEqual(["zz_pin_tie_a", "zz_pin_tie_b"]);
    expect(names.slice(2)).toEqual(
      names.slice(2).filter((name) => getTool(name)?.source === "player-one"),
    );
    expect(names.slice(2)).toEqual([...names.slice(2)].sort((a, b) => a.localeCompare(b)));
    expect(names).toContain("read");
    expect(searchTools("contents", 1).map((entry) => entry.name)).toEqual(["zz_pin_tie_a"]);
  });

  it("returns nothing for a query no entry matches", () => {
    // Words are scored one by one now, so the query must carry none that any
    // description uses ("such", "anywhere" and "capability" all do).
    expect(searchTools("zzqxv plorfwib")).toEqual([]);
  });
});
