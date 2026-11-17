import { describe, expect, it } from "vitest";
import type { ConnectedMemory, MemoryAccount } from "@/gateway/memoryAccountsApi";
import {
  ALL,
  filterEntries,
  instanceKind,
  kindOptions,
  kindTotal,
  memoryInProject,
  spaceEntries,
  tagOptions,
  type SpaceFilters,
} from "@/lib/memory-spaces-list";
import type { MemorySystemRow } from "@/monitors/memory-systems";

/**
 * The Memories page's one list: every kind of space in it, each with its label, and filters whose counts are the
 * rows they leave (Frank, 17 Nov 2026).
 */

const system = (slug: string, audience: "internal" | "public", categories: string[] = []) =>
  ({ slug, title: slug, summary: null, purpose: null, audience, categories }) as unknown as MemorySystemRow;
const memory = (sourceId: string, providerName: string, extra: Partial<ConnectedMemory> = {}) =>
  ({ sourceId, name: sourceId, providerName, space: sourceId, projectIds: [], everyProject: false, ...extra }) as unknown as ConnectedMemory;
const own = { own: true, providerName: "Fold Community", declares: { serves: ["notes", "files"] } } as unknown as MemoryAccount;
const chatIndex = { own: true, providerName: "Chat index", declares: { serves: ["chats"] } } as unknown as MemoryAccount;

const SYSTEMS = [system("recipes", "internal", ["kitchen"]), system("press", "public", ["kitchen", "media"]), system("ops", "internal")];
const MEMORIES = [memory("launch", "Fold"), memory("notes", "Fold"), memory("local", "Fold Community")];
const entries = spaceEntries(SYSTEMS, MEMORIES, "Fold Community");
const base: SpaceFilters = { audience: "all", kind: ALL, tag: ALL, query: "" };

describe("the one list of memory spaces", () => {
  it("labels this instance's spaces with the provider that keeps them, the way the runtime names it", () => {
    expect(instanceKind([chatIndex, own])).toBe("Fold Community");
    // Until the runtime has said, the spaces carry no label rather than one the page makes up.
    expect(instanceKind([chatIndex])).toBeNull();
    expect(instanceKind(undefined)).toBeNull();
    expect(entries.map((entry) => [entry.key, entry.kind])).toEqual([
      ["space:recipes", "Fold Community"],
      ["space:press", "Fold Community"],
      ["space:ops", "Fold Community"],
      ["memory:launch", "Fold"],
      ["memory:notes", "Fold"],
      ["memory:local", "Fold Community"],
    ]);
  });

  it("leaves an unlabelled space out of the kind choices, under All only", () => {
    const unlabelled = spaceEntries(SYSTEMS, MEMORIES, null);
    expect(kindOptions(unlabelled, base)).toEqual([
      { kind: "Fold", count: 2 },
      { kind: "Fold Community", count: 1 },
    ]);
    expect(filterEntries(unlabelled, { ...base, kind: "Fold" })).toHaveLength(2);
    expect(filterEntries(unlabelled, base)).toHaveLength(6);
  });

  it("counts each kind as the rows choosing it would leave", () => {
    expect(kindOptions(entries, base)).toEqual([
      { kind: "Fold Community", count: 4 },
      { kind: "Fold", count: 2 },
    ]);
    expect(kindTotal(entries, base)).toBe(6);
    // A tag, the audience and a search narrow every kind's count; a connected memory has no tag or audience.
    expect(kindOptions(entries, { ...base, tag: "kitchen" })).toEqual([
      { kind: "Fold Community", count: 2 },
      { kind: "Fold", count: 0 },
    ]);
    expect(kindOptions(entries, { ...base, audience: "internal" })).toEqual([
      { kind: "Fold Community", count: 2 },
      { kind: "Fold", count: 0 },
    ]);
    expect(kindOptions(entries, { ...base, query: "launch" })).toEqual([
      { kind: "Fold Community", count: 0 },
      { kind: "Fold", count: 1 },
    ]);
  });

  it("counts each tag as the rows choosing it would leave, over the kind chosen", () => {
    expect(tagOptions(entries, base)).toEqual([
      { tag: "kitchen", count: 2 },
      { tag: "media", count: 1 },
    ]);
    expect(tagOptions(entries, { ...base, audience: "public" })).toEqual([
      { tag: "kitchen", count: 1 },
      { tag: "media", count: 1 },
    ]);
    expect(tagOptions(entries, { ...base, kind: "Fold" })).toEqual([
      { tag: "kitchen", count: 0 },
      { tag: "media", count: 0 },
    ]);
  });

  it("combines the filters, and what a count says is what the list shows", () => {
    const shown = (filters: SpaceFilters) => filterEntries(entries, filters).map((entry) => entry.key);
    expect(shown({ ...base, kind: "Fold" })).toEqual(["memory:launch", "memory:notes"]);
    expect(shown({ ...base, kind: "Fold Community", tag: "kitchen" })).toEqual(["space:recipes", "space:press"]);
    expect(shown({ ...base, audience: "public" })).toEqual(["space:press"]);
    for (const option of kindOptions(entries, { ...base, tag: "kitchen" })) {
      expect(filterEntries(entries, { ...base, tag: "kitchen", kind: option.kind })).toHaveLength(option.count);
    }
  });

  it("shows a connected memory in a project it is used in, or in every project", () => {
    expect(memoryInProject(memory("a", "Fold", { projectIds: ["p-1"] }), "p-1")).toBe(true);
    expect(memoryInProject(memory("a", "Fold", { projectIds: ["p-1"] }), "p-2")).toBe(false);
    expect(memoryInProject(memory("a", "Fold", { everyProject: true }), "p-2")).toBe(true);
    expect(memoryInProject(memory("a", "Fold"), undefined)).toBe(true);
  });
});
