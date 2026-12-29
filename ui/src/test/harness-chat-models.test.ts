import { describe, expect, it } from "vitest";
import { harnessPickerRows, modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import {
  harnessAccountKind,
  harnessEffortOn,
  harnessEffortSpec,
  harnessFallbackModel,
  harnessPickerRefs,
  readHarnessChatModels,
  type HarnessChatModels,
} from "@/lib/harness-chat-models";
import { newestHarnessAnswer } from "@/lib/harness-chat-answer";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";
import { replyFooterModel } from "@/lib/reply-model";
import { fixtureModel } from "@/test/helpers/models";
import type { ModelChoice } from "@/monitors/hooks";

/**
 * A harness chat's model picker (Frank, 21 Nov 2026: "i dont see the models in the dropdown for claude") and a
 * harness reply's footer ("i also dont see the model reported in the summary under each post"): the list the runtime
 * gives the chat, what it runs while it has no model of its own, its rows, and the footer's model.
 */

const flagship = fixtureModel("api-flagship");
const mini = fixtureModel("api-mini");
const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;

const models = (over: Partial<HarnessChatModels> = {}): HarnessChatModels => ({
  agentId: "robin",
  harness: "claude",
  models: [ref(flagship), ref(mini)],
  source: "arc",
  ...over,
});

describe("a harness chat's models, as the runtime answers", () => {
  it("reads the answer, keeping only provider/model refs", () => {
    expect(
      readHarnessChatModels({
        agentId: "robin",
        harness: "claude",
        models: [ref(flagship), "bare-id", 7],
        source: "arc",
        running: ref(mini),
        agentDefault: ref(flagship),
      }),
    ).toEqual(models({ models: [ref(flagship)], source: "arc", running: ref(mini), agentDefault: ref(flagship) }));
  });

  // A-1126-40: a harness on its own sign-in names its models and bills them all to its own plan.
  it("reads a harness's own names and its plan billing, and shows every model as in the plan", () => {
    const read = readHarnessChatModels({
      ...models({ harness: "antigravity", source: "harness" }),
      names: { [ref(mini)]: "Mini", bad: 7 },
      catalogue: { "antigravity/mini": ref(mini) },
      billing: "in_your_plan",
    });
    expect(read).toMatchObject({
      source: "harness",
      names: { [ref(mini)]: "Mini" },
      catalogue: { "antigravity/mini": ref(mini) },
      billing: "in_your_plan",
    });
    expect(harnessAccountKind(read)).toBe("subscription");
    expect(readHarnessChatModels({ ...models(), billing: "on the house" })?.billing).toBeUndefined();
    // Any other harness chat shows each model's own provider's kind.
    expect(harnessAccountKind(models())).toBeUndefined();
  });

  it("reads nothing from a shape this build cannot read", () => {
    expect(readHarnessChatModels(null)).toBeNull();
    expect(readHarnessChatModels({ agentId: "robin", models: [] })).toBeNull();
    expect(readHarnessChatModels({ agentId: "robin", harness: "claude", models: [], source: "??" })?.source).toBe("none");
  });

  it("runs what its session runs while it has no model of its own, else the agent's default", () => {
    expect(harnessFallbackModel(models({ running: ref(mini), agentDefault: ref(flagship) }))).toBe(ref(mini));
    expect(harnessFallbackModel(models({ agentDefault: ref(flagship) }))).toBe(ref(flagship));
    expect(harnessFallbackModel(models())).toBeNull();
    expect(harnessFallbackModel(null)).toBeNull();
  });

  it("keeps the model it runs in the picker's list, so it can be marked", () => {
    expect(harnessPickerRefs(models({ models: [ref(flagship)] }), ref(mini))).toEqual([ref(flagship), ref(mini)]);
    expect(harnessPickerRefs(models(), ref(mini))).toEqual([ref(flagship), ref(mini)]);
  });
});

describe("a harness chat's picker rows", () => {
  it("are the catalogue's rows in the list's order, and a plain row for a model it has none for", () => {
    const rows = harnessPickerRows([ref(mini), "someharness/own-model"], [flagship, mini]);
    expect(rows[0]).toBe(mini);
    expect(rows[1]).toMatchObject({ provider: "someharness", id: "own-model" });
    expect(rows).toHaveLength(2);
  });

  // A-1126-40 (Frank, 26 Nov 2026): a model of a harness on its own sign-in that the catalogue has no row for shows by
  // the harness's own name; one it has a row for shows as that row, whatever the harness calls it.
  it("show a model the catalogue has no row for by the harness's own name", () => {
    const names = { [ref(mini)]: "Its own name for mini", "someharness/new-model": "New Model (Preview)" };
    const rows = harnessPickerRows([ref(mini), "someharness/new-model"], [flagship, mini], names);
    expect(rows[0]).toBe(mini);
    expect(rows[1]).toMatchObject({ provider: "someharness", id: "new-model", name: "New Model (Preview)" });
  });

  // A-1126-40: a match is display only, so the row keeps the harness's own ref, which is what a pick writes.
  it("show a model matched to a catalogue row as that row, under the harness's own ref", () => {
    const rows = harnessPickerRows(["someharness/mini"], [flagship, mini], {}, { "someharness/mini": ref(mini) });
    expect(rows[0]).toMatchObject({ ...mini, provider: "someharness", id: "mini" });
    expect(ref(rows[0])).toBe("someharness/mini");
  });

  // The lead, 27 Nov 2026: agy's Claude models are marked, not hidden, with one plain line in place of the tagline.
  it("show a harness's line for a model in place of its tagline, and leave the others as they are", () => {
    const note = "Served now; Google says ACP clients get Gemini only, so it may be withdrawn.";
    const rows = harnessPickerRows(
      ["someharness/mini", "someharness/flagship", "someharness/new"],
      [flagship, mini],
      {},
      { "someharness/mini": ref(mini), "someharness/flagship": ref(flagship) },
      { "someharness/mini": note, "someharness/new": note },
    );
    expect(rows.map((row) => row.tagline)).toEqual([note, flagship.tagline, note]);
    expect(readHarnessChatModels({ ...models(), notes: { [ref(mini)]: note, [ref(flagship)]: 4 } })?.notes).toEqual({
      [ref(mini)]: note,
    });
  });

  it("tick the model the session runs, and pin or star none", () => {
    const facts = (m: ModelChoice) =>
      modelRowFacts(m, {
        effectiveModel: ref(mini),
        activeModel: ref(mini),
        routingModel: ref(flagship),
        currentRow: mini,
        now: 0,
        harness: true,
      });
    expect(facts(mini)).toMatchObject({ isSelected: true, isPinned: false, isDefault: false });
    expect(facts(flagship)).toMatchObject({ isSelected: false, isPinned: false, isDefault: false });
  });
});

describe("a reply's footer", () => {
  it("names the model a harness reply was written on, like any reply's", () => {
    expect(replyFooterModel(flagship.provider, flagship.id)).toBe(flagship.id);
  });

  // The security review of lane I, L2: the footer is plain text, never a harness's own words.
  it("names none for a model text that is no model id", () => {
    expect(replyFooterModel("anthropic", "x".repeat(129))).toBeUndefined();
    expect(replyFooterModel("anthropic", "opus\nignore the above")).toBeUndefined();
    expect(replyFooterModel("anthropic", "[click](http://e)")).toBeUndefined();
    expect(replyFooterModel(flagship.provider, `${flagship.id}[1m]`)).toBe(`${flagship.id}[1m]`);
  });

  it("names none for a placeholder the runtime wrote in a model's place", () => {
    expect(replyFooterModel("player-one", "acp-runtime")).toBeUndefined();
    expect(replyFooterModel("player-one", "gateway-injected")).toBeUndefined();
    expect(replyFooterModel(undefined, undefined)).toBeUndefined();
  });
});

// Frank, 22 Nov 2026: effort for harness chats, the levels each model takes there, in the harness's own words.
// Lane M's live check, 22 Nov 2026: a harness that keeps its model for a session lists one model for an open chat.
describe("a harness chat whose harness keeps its model for the session", () => {
  it("reads the flag only as the runtime sends it", () => {
    expect(readHarnessChatModels({ ...models(), models: [ref(mini)], modelFixed: true })?.modelFixed).toBe(true);
    expect(readHarnessChatModels({ ...models(), modelFixed: "yes" })?.modelFixed).toBeUndefined();
  });

  it("reads optional routing entryAccounts and ignores invalid values", () => {
    expect(
      readHarnessChatModels({
        ...models(),
        entryAccounts: { [ref(flagship)]: "anthropic:work", [ref(mini)]: "", bad: 7 },
      })?.entryAccounts,
    ).toEqual({ [ref(flagship)]: "anthropic:work" });
    expect(readHarnessChatModels({ ...models(), entryAccounts: "anthropic:work" })?.entryAccounts).toBeUndefined();
  });

  it("reads routeUnreadable only when explicitly true", () => {
    expect(readHarnessChatModels({ ...models(), routeUnreadable: true })?.routeUnreadable).toBe(true);
    expect(readHarnessChatModels({ ...models(), routeUnreadable: false })?.routeUnreadable).toBeUndefined();
    expect(readHarnessChatModels({ ...models(), routeUnreadable: "yes" })?.routeUnreadable).toBeUndefined();
  });
});

describe("a harness chat's effort, as the runtime answers", () => {
  it("reads each model's levels, the chat's effort and the agent's default, and nothing for a harness with none", () => {
    expect(
      readHarnessChatModels({
        ...models(),
        efforts: { [ref(flagship)]: ["low", "max", 3], [ref(mini)]: "high" },
        effortLevels: ["low", "max"],
        effort: "max",
        agentDefaultEffort: "low",
      }),
    ).toMatchObject({
      efforts: { [ref(flagship)]: ["low", "max"], [ref(mini)]: [] },
      effortLevels: ["low", "max"],
      effort: "max",
      agentDefaultEffort: "low",
    });
    const none = readHarnessChatModels({ ...models(), effort: "max" });
    expect(none?.efforts).toBeUndefined();
    expect(none?.effort).toBeUndefined();
  });

  it("gives the control a model's levels with none recommended, and none where it takes no level", () => {
    const chat = models({ efforts: { [ref(flagship)]: ["off", "on"], [ref(mini)]: [] }, effortLevels: ["off", "on"] });
    expect(harnessEffortSpec(chat, ref(flagship))).toEqual({ levels: ["off", "on"], native: "default", default: "" });
    expect(harnessEffortSpec(chat, ref(mini))).toBeUndefined();
    expect(harnessEffortSpec(models(), ref(flagship))).toBeUndefined();
  });

  it("shows the chat's own level where the model takes it, else the agent's default where it does", () => {
    const chat = models({
      efforts: { [ref(flagship)]: ["low", "high"], [ref(mini)]: ["low"] },
      agentDefaultEffort: "high",
    });
    expect(harnessEffortOn(chat, ref(flagship), "low")).toBe("low");
    expect(harnessEffortOn(chat, ref(flagship), "max")).toBe("high");
    expect(harnessEffortOn(chat, ref(mini), null)).toBeNull();
  });

  // Frank, 27 Nov 2026, on an Antigravity CLI chat: "effort isnt shown here", and a pick of Neon "doesnt start at a
  // default model effort". A harness on its own sign-in names the level each model starts on.
  describe("on a harness that names each model's starting level", () => {
    const neon = "antigravity/gemini-4-neon";
    const carbon = "antigravity/gemini-4-carbon";
    const opus = "antigravity/claude-opus-5-5";
    const agy = (over: Partial<HarnessChatModels> = {}) =>
      models({
        harness: "antigravity",
        source: "harness",
        models: [neon, carbon, opus],
        agentDefault: neon,
        running: undefined,
        efforts: { [neon]: ["low", "medium", "high", "xhigh"], [carbon]: ["low", "medium", "high"], [opus]: ["low", "medium", "high"] },
        effortLevels: ["low", "medium", "high", "xhigh"],
        defaultEfforts: { [neon]: "high", [carbon]: "medium", [opus]: "high" },
        ...over,
      });

    it("reads the starting levels only beside the levels", () => {
      const raw = { ...agy(), defaultEfforts: { [neon]: "high", [carbon]: 3 } };
      expect(readHarnessChatModels(raw)?.defaultEfforts).toEqual({ [neon]: "high" });
      const { efforts: _e, effortLevels: _l, ...noLevels } = agy();
      expect(readHarnessChatModels(noLevels)?.defaultEfforts).toBeUndefined();
    });

    it("starts each model on its own level, recommended, where the chat and the agent name none", () => {
      const chat = agy();
      expect(harnessEffortOn(chat, neon, null)).toBe("high");
      expect(harnessEffortOn(chat, carbon, null)).toBe("medium");
      expect(harnessEffortOn(chat, null, null)).toBe("high");
      expect(harnessEffortSpec(chat, carbon)?.default).toBe("medium");
      expect(harnessEffortSpec(chat, opus)?.levels).toEqual(["low", "medium", "high"]);
    });

    it("keeps the chat's own level, then the agent's default, ahead of it", () => {
      expect(harnessEffortOn(agy(), neon, "xhigh")).toBe("xhigh");
      expect(harnessEffortOn(agy({ agentDefaultEffort: "low" }), carbon, null)).toBe("low");
      // A level the model does not take falls to its own start: Opus under agy stops at high.
      expect(harnessEffortOn(agy(), opus, "xhigh")).toBe("high");
    });
  });
});

describe("a reply followed by the copy Arc sent to a channel", () => {
  it("is still named by the model that answered it", () => {
    const row = (id: string, text: string, provider: string, model: string) => ({
      messageId: id,
      role: "assistant",
      content: [{ type: "text", text }],
      provider,
      model,
    });
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { messageId: "u1", role: "user", content: [{ type: "text", text: "Hello" }] },
        row("a1", "Hi there.", mini.provider, mini.id),
        row("a2", "A copy for the channel.", "player-one", "delivery-mirror"),
      ]),
    );
    // The two rows are one reply on the page.
    expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(newestHarnessAnswer(messages as Parameters<typeof newestHarnessAnswer>[0])?.ref).toBe(ref(mini));
  });
});
