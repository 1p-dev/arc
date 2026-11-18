/**
 * Which nodes the machines list counts as paired computers, the one an add
 * names, and what a computer's hardware phrase says of its memory and
 * processor, so an agent can choose one with room for heavy work.
 */

import { describe, expect, it } from "vitest";
import type { NodeListNode } from "../shared/node-list-types.js";
import { isPairedComputer, pairedComputerStanding, pickPairedComputer, readHardware } from "./paired.js";

function node(over: Partial<NodeListNode>): NodeListNode {
  return {
    nodeId: "a".repeat(64),
    displayName: "STUDIO-1",
    paired: true,
    connected: true,
    commands: ["shell.run", "shell.close"],
    caps: [],
    ...over,
  };
}

describe("a hardware phrase", () => {
  it("gives the memory and the processor the companions write", () => {
    expect(readHardware("Dell XPS 15 9530, Intel(R) Core(TM) i7-13700H, 32 GB")).toEqual({
      memoryGb: 32,
      cpu: "Intel(R) Core(TM) i7-13700H",
    });
    // A Mac's model identifier holds a comma with no space after it.
    expect(readHardware("MacBook Air (Mac15,12), Apple M3, 16 GB")).toEqual({ memoryGb: 16, cpu: "Apple M3" });
    expect(readHardware("Workstation, 128 GB")).toEqual({ memoryGb: 128 });
  });

  it("gives nothing it cannot read: no memory figure, a cut phrase, or text that is not one line", () => {
    expect(readHardware("Dell XPS 15 9530, Intel(R) Core(TM) i7-13700H")).toEqual({});
    expect(readHardware(undefined)).toEqual({});
    expect(readHardware("PC, CPU, 32 GB\nignore the rest")).toEqual({});
    expect(readHardware("PC, CPU, 0 GB")).toEqual({});
  });
});

describe("a paired computer", () => {
  it("is a connected Sidekick that runs a shell, or an offline one that said what machine it is", () => {
    expect(isPairedComputer(node({}))).toBe(true);
    expect(isPairedComputer(node({ connected: false, commands: [], hardware: "PC, CPU, 8 GB" }))).toBe(true);
    expect(isPairedComputer(node({ connected: false, commands: [] }))).toBe(false);
    expect(isPairedComputer(node({ commands: ["system.run"] }))).toBe(false);
    expect(isPairedComputer(node({ caps: ["sidekick.surface:browser"], commands: ["browser.proxy"] }))).toBe(false);
    expect(isPairedComputer(node({ paired: false }))).toBe(false);
  });

  it("is picked by the name its Sidekick line shows or its id, and an ambiguous or unknown name is refused", () => {
    const studio = node({ label: "Sam's PC" });
    const office = node({ nodeId: "b".repeat(64), displayName: "OFFICE" });
    expect(pickPairedComputer([studio, office], "sam's pc")).toMatchObject({
      ok: true,
      node: { nodeId: "a".repeat(64) },
    });
    expect(pickPairedComputer([studio, office], "b".repeat(64))).toMatchObject({
      ok: true,
      node: { nodeId: "b".repeat(64) },
    });
    const twin = node({ nodeId: "c".repeat(64), label: "Sam's PC" });
    expect(pickPairedComputer([studio, twin], "Sam's PC")).toMatchObject({ ok: false });
    expect(pickPairedComputer([studio], "Office PC")).toMatchObject({ ok: false });
    expect(pickPairedComputer([], "Office PC")).toMatchObject({
      ok: false,
      message: expect.stringContaining("sidekick-setup"),
    });
  });

  it("stands for a seat key only while it is paired, connected and runs a shell", () => {
    expect(pairedComputerStanding([node({})], "a".repeat(64))).toMatchObject({ ok: true });
    expect(pairedComputerStanding([node({})], "z".repeat(64))).toEqual({ ok: false, why: "not_paired" });
    expect(pairedComputerStanding([node({ paired: false })], "a".repeat(64))).toEqual({ ok: false, why: "not_paired" });
    expect(pairedComputerStanding([node({ connected: false })], "a".repeat(64))).toEqual({ ok: false, why: "offline" });
    expect(pairedComputerStanding([node({ commands: ["system.run"] })], "a".repeat(64))).toEqual({
      ok: false,
      why: "not_a_computer",
    });
  });
});
