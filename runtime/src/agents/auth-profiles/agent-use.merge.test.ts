import { describe, expect, it, vi } from "vitest";

// A provider's default and note are merged field by field (A-1127-11): the default from its catalogue file, else its
// harness's sign-in hook, else on; the note from the catalogue, else the hook. A catalogue that gives only a note never
// hides the hook's default.

const world = vi.hoisted(() => ({ account: undefined as undefined | Record<string, unknown> }));
vi.mock("../../catalog/curated-models.js", () => ({ curatedProviderAccount: () => world.account }));
vi.mock("../../plugins/provider-runtime.js", () => ({
  resolveProviderAgentUseSwitchWithPlugin: ({ provider }: { provider: string }) =>
    provider === "own-sign-in"
      ? {
          default: "off",
          note: "The hook's note.",
          noteLinks: { label: "Its answers", urls: ["https://example.com/a"] },
        }
      : undefined,
}));

const { agentUseProviderFacts } = await import("./agent-use.js");

describe("agentUseProviderFacts merges field by field", () => {
  it("keeps the hook's default under a catalogue note, with the catalogue's note and no hook links", () => {
    world.account = { agentUseNote: "The catalogue's note." };
    expect(agentUseProviderFacts("own-sign-in")).toEqual({ default: "off", note: "The catalogue's note." });
  });

  it("takes the catalogue's default over the hook's, and the hook's note and links beneath it", () => {
    world.account = { agentUseDefault: "on" };
    expect(agentUseProviderFacts("own-sign-in")).toEqual({
      default: "on",
      note: "The hook's note.",
      noteLinks: { label: "Its answers", urls: ["https://example.com/a"] },
    });
  });

  it("takes the catalogue's links with the catalogue's note, as a copy", () => {
    const links = { label: "Their answers", urls: ["https://example.com/b"] };
    world.account = { agentUseDefault: "off", agentUseNote: "The catalogue's note.", agentUseNoteLinks: links };
    const facts = agentUseProviderFacts("own-sign-in");
    expect(facts).toEqual({ default: "off", note: "The catalogue's note.", noteLinks: links });
    expect(facts?.noteLinks?.urls).not.toBe(links.urls);
  });

  it("drops catalogue links that come without a catalogue note, keeping the hook's note and links", () => {
    world.account = { agentUseNoteLinks: { label: "Stray", urls: ["https://example.com/c"] } };
    expect(agentUseProviderFacts("own-sign-in")).toEqual({
      default: "off",
      note: "The hook's note.",
      noteLinks: { label: "Its answers", urls: ["https://example.com/a"] },
    });
  });

  it("is nothing for a provider neither speaks for", () => {
    world.account = undefined;
    expect(agentUseProviderFacts("someone-else")).toBeUndefined();
  });
});
