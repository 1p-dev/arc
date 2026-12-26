import { describe, expect, it } from "vitest";
import { newlyNamedConfigAccountPaths } from "./config-account-guard.js";

const NAMED = "anthropic/claude-opus-5-5@anthropic:work";
const helper = (id: string, model: unknown) => ({ id, subagents: { model } });
const agents = (...list: unknown[]) => ({ agents: { list } });

describe("the accounts named in the config's model settings", () => {
  it.each([
    ["agents.defaults.subagents.model", { agents: { defaults: { subagents: { model: NAMED } } } }],
    ["agents.defaults.modelPicks.cheap", { agents: { defaults: { modelPicks: { cheap: `${NAMED}[low]` } } } }],
    ["agents.defaults.sentry.model", { agents: { defaults: { sentry: { model: NAMED } } } }],
    ["agents.list.robin.subagents.model.primary", agents(helper("robin", { primary: NAMED }))],
    ["agents.list.robin.subagents.model.fallbacks", agents(helper("robin", { fallbacks: ["openai/gpt-6", NAMED] }))],
    ["messages.tts.summaryModel", { messages: { tts: { summaryModel: NAMED } } }],
    ["hooks.gmail.model", { hooks: { gmail: { model: NAMED } } }],
    ["hooks.mappings.inbox.model", { hooks: { mappings: [{ id: "inbox", model: NAMED }] } }],
    ["channels.modelByChannel.telegram.*", { channels: { modelByChannel: { telegram: { "*": NAMED } } } }],
    ["plugins.entries.notes.config.fastModel", { plugins: { entries: { notes: { config: { fastModel: NAMED } } } } }],
    ["tools.media.image.models.profile", { tools: { media: { image: { models: [{ profile: "openai:work" }] } } } }],
  ])("are found where one is newly named: %s", (path, config) => {
    expect(newlyNamedConfigAccountPaths({}, config)).toEqual([path]);
    expect(newlyNamedConfigAccountPaths(config, config)).toEqual([]);
    expect(newlyNamedConfigAccountPaths(config, {})).toEqual([]);
  });

  it("are not a model without one, a dated model, or a provider's own definition", () => {
    const config = {
      ...agents(helper("robin", "openai/gpt-6[high]"), helper("scout", "anthropic/claude-opus@20260101")),
      models: { providers: { local: { headers: { "x-model": "a/b@c" }, models: [{ id: "a/b@c" }] } } },
      auth: { note: "a/b@c" },
    };
    expect(newlyNamedConfigAccountPaths({}, config)).toEqual([]);
  });

  it("are found in a configured model's own ref, and behind its alias", () => {
    const configured = (model?: string) => ({
      agents: {
        defaults: { models: { "custom/m@work": { alias: "Mine" } }, ...(model ? { subagents: { model } } : {}) },
      },
    });
    expect(newlyNamedConfigAccountPaths({}, configured())).toEqual(["agents.defaults.models"]);
    expect(newlyNamedConfigAccountPaths(configured(), configured("mine[high]"))).toEqual([
      "agents.defaults.subagents.model",
    ]);
    expect(newlyNamedConfigAccountPaths(configured("mine"), configured("mine"))).toEqual([]);
  });

  it("are not a chat's id that a channel's models are kept by", () => {
    const channels = { modelByChannel: { whatsapp: { "120363000000000000@g.us": "openai/gpt-6" } } };
    expect(newlyNamedConfigAccountPaths({}, { channels })).toEqual([]);
  });

  it("are new for another agent, and for a second entry of the same agent", () => {
    const before = agents(helper("robin", NAMED));
    const path = (id: string) => [`agents.list.${id}.subagents.model`];
    expect(newlyNamedConfigAccountPaths(before, agents(helper("robin", NAMED), helper("scout", NAMED)))).toEqual(
      path("scout"),
    );
    const twice = agents(helper("robin", NAMED), helper("robin", "openai/gpt-6"));
    expect(newlyNamedConfigAccountPaths({}, twice)).toEqual(path("robin"));
    expect(newlyNamedConfigAccountPaths(before, agents(helper("robin", NAMED), helper("robin", NAMED)))).toEqual(
      path("robin"),
    );
    // Only their order moved.
    const two = [helper("robin", NAMED), helper("scout", "openai/gpt-6")];
    expect(newlyNamedConfigAccountPaths(agents(...two), agents(...two.toReversed()))).toEqual([]);
  });
});
