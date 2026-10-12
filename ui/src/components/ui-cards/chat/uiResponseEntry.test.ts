import { describe, expect, it } from "vitest";
import { parseUiResponseEntry, supersededInThread } from "./uiResponseEntry";

const ID = "ui_abcdefghijklmnopqrst";
const marker = (body: Record<string, unknown>, uiId = ID) => `<!-- ui_response:${uiId} ${JSON.stringify(body)} -->`;
const text = `Which hotel?: choose\nselection: opt-0, opt-2\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: ["opt-0", "opt-2"] } })}`;

describe("reading a card press's user entry", () => {
  it("reads the marker: the card, the action, round and revision, the values and the title off the first readable line", () => {
    expect(parseUiResponseEntry(text)).toEqual({ uiId: ID, action: "choose", round: 1, revision: 1, values: { selection: ["opt-0", "opt-2"] }, title: "Which hotel?" });
  });

  it("prefers the metadata the doors wiring stamps, and takes the values from the marker when the metadata carries none", () => {
    const entry = parseUiResponseEntry(text, { uiResponse: { uiId: ID, action: "choose", round: 2, revision: 3 } });
    expect(entry).toMatchObject({ round: 2, revision: 3, values: { selection: ["opt-0", "opt-2"] } });
    expect(parseUiResponseEntry("plain words", { uiResponse: { uiId: ID, action: "confirm", round: 1, revision: 1 } })).toEqual({
      uiId: ID,
      action: "confirm",
      round: 1,
      revision: 1,
      values: {},
      title: "plain words",
    });
  });

  it("reads a press's context, which row's button, from the marker or from the browser's own preview row (live check 2026-10-12)", () => {
    const pressed = `Four kettles: shortlist\nproduct: Smeg\n\n${marker({ action: "shortlist", round: 1, revision: 1, values: {}, context: { product: "Smeg" } })}`;
    expect(parseUiResponseEntry(pressed)).toMatchObject({ action: "shortlist", values: {}, context: { product: "Smeg" } });
    expect(parseUiResponseEntry("Four kettles: shortlist", { uiResponse: { uiId: ID, action: "shortlist", round: 1, revision: 1, context: { product: "Kestrel" } } })?.context).toEqual({ product: "Kestrel" });
    // A press with none has none, and a context that is not a record is not one.
    expect(parseUiResponseEntry(text)).not.toHaveProperty("context");
    expect(parseUiResponseEntry(`T: a\n\n${marker({ action: "a", round: 1, revision: 1, values: {}, context: ["x"] })}`)).not.toHaveProperty("context");
  });

  it("reads nothing from prose, a damaged marker or a marker with no action", () => {
    expect(parseUiResponseEntry("just words")).toBeNull();
    expect(parseUiResponseEntry(`x\n\n<!-- ui_response:${ID} not json -->`)).toBeNull();
    expect(parseUiResponseEntry(`x\n\n${marker({ round: 1 })}`)).toBeNull();
    expect(parseUiResponseEntry("x", { uiResponse: { uiId: ID } })).toBeNull();
  });

  it("sees a later reopen or a higher revision of the same card as superseding, and nothing else", () => {
    const entry = parseUiResponseEntry(text)!;
    const rows = [
      { id: "m1", role: "user", content: text },
      { id: "m2", role: "assistant", content: "ok" },
      { id: "m3", role: "user", content: `Other: choose\n\n${marker({ action: "choose", round: 1, revision: 1, values: {} }, "ui_someothercard000000")}` },
    ];
    expect(supersededInThread(rows, "m1", entry)).toBe(false);
    expect(supersededInThread([...rows, { id: "m4", role: "user", content: `x\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}` }], "m1", entry)).toBe(true);
    expect(supersededInThread([...rows, { id: "m4", role: "user", content: `x\n\n${marker({ action: "choose", round: 1, revision: 2, values: {} })}` }], "m1", entry)).toBe(true);
    // An earlier row never supersedes a later one; an unknown message id supersedes nothing.
    expect(supersededInThread([{ id: "m0", role: "user", content: `x\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}` }, ...rows], "m1", entry)).toBe(false);
    expect(supersededInThread(rows, "missing", entry)).toBe(false);
  });
});
