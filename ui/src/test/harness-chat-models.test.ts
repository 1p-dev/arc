import { describe, expect, it } from "vitest";
import { harnessPickerRows, modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import {
  harnessFallbackModel,
  harnessPickerRefs,
  readHarnessChatModels,
  type HarnessChatModels,
} from "@/lib/harness-chat-models";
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
        source: "harness",
        running: ref(mini),
        agentDefault: ref(flagship),
      }),
    ).toEqual(models({ models: [ref(flagship)], source: "harness", running: ref(mini), agentDefault: ref(flagship) }));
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
