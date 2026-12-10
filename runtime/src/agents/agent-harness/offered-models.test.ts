import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessChatModelsDeps } from "../harness-chat-model/chat-models.js";
import { harnessOfferedModels, offeredModelRefusal } from "./offered-models.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "./store.js";

/**
 * The models Arc's endpoint offers a harness agent, for its page's Model section: the chat picker's own function asked
 * about the agent as if it named no models and no default, so the page narrows what the picker would offer and the two
 * never disagree. And the refusal of a default or allowed model it is not offered, which names what is. Every harness
 * runs through Arc (Frank, 22 Nov 2026), so there is no own sign-in's list beside it.
 */

useFixtureCatalogue();

const cfg = {} as PlayerOneConfig;
const top = () => fixtureModel("named-flagship");
const small = () => fixtureModel("named-small");

function served(...models: Array<ReturnType<typeof fixtureModel>>) {
  return {
    provider: models[0].provider,
    main: models[0].id,
    served: models.map((model) => ({ id: model.id, names: { ...model.row.harnessNames } })),
  };
}

function row(overrides: Partial<AgentHarnessRow> = {}): AgentHarnessRow {
  return { ...defaultAgentHarnessRow("robin", "claude"), ...overrides };
}

function deps(overrides: Partial<HarnessChatModelsDeps> = {}): HarnessChatModelsDeps {
  return {
    row: () => row(),
    endpointAccess: () => undefined,
    arcModels: vi.fn(async () => served(top(), small())),
    poolProviders: async () => [top().provider],
    routeModel: async () => top().ref,
    reported: async () => undefined,
    ...overrides,
  };
}

describe("what Arc offers a harness agent", () => {
  it("is what Arc's endpoint serves it, whatever the agent allows", async () => {
    // The agent already narrowed its chats to one model and set a default: the page still needs the whole offer.
    const narrowed = row({ models: [small().ref], model: small().ref });

    const offered = await harnessOfferedModels({ cfg, row: narrowed }, deps());

    expect(offered.models).toEqual([top().ref, small().ref]);
  });

  it("is what its routing profile serves, and Automatic is that profile's first model", async () => {
    const arcModels = vi.fn(async () => served(small(), top()));
    const offered = await harnessOfferedModels(
      { cfg, row: row({ routingProfile: "gpt-coding" }) },
      deps({ arcModels }),
    );

    expect(arcModels).toHaveBeenCalledWith({
      harness: "claude",
      cfg,
      profile: "gpt-coding",
      sessionKey: "agent:robin:acp:settings",
    });
    expect(offered.models).toEqual([small().ref, top().ref]);
    expect(offered.automatic).toBe(small().ref);
  });

  it("says what Automatic means now: the route's model, not the agent's own default", async () => {
    const offered = await harnessOfferedModels({ cfg, row: row({ model: small().ref }) }, deps());

    expect(offered.automatic).toBe(top().ref);
  });

  describe("the effort levels a default effort may be", () => {
    it("are, for each model, what the chat picker offers: the catalogue's levels the harness takes", async () => {
      const offered = await harnessOfferedModels(
        { cfg, row: row() },
        // The catalogue's levels for any model: one the harness takes and one it does not.
        deps({ catalogueEfforts: () => ["low", "high", "turbo"] }),
      );

      expect(offered.efforts?.[top().ref]).toEqual(["low", "high"]);
      // What Automatic runs on is the route's model.
      expect(offered.automaticEfforts).toEqual(["low", "high"]);
    });

    it("are an empty list for a model that takes none, so the page shows no control for it", async () => {
      const offered = await harnessOfferedModels({ cfg, row: row() }, deps({ catalogueEfforts: () => undefined }));

      expect(offered.efforts?.[top().ref]).toEqual([]);
      expect(offered.automaticEfforts).toEqual([]);
    });

    it("are not there for a harness that takes no effort at all", async () => {
      const offered = await harnessOfferedModels(
        { cfg, row: row({ harness: "gemini" as never }) },
        deps({ row: () => row({ harness: "gemini" as never }) }),
      );

      expect(offered).not.toHaveProperty("efforts");
      expect(offered).not.toHaveProperty("automaticEfforts");
    });

    it("are those of what Automatic runs on, whatever default the agent holds", async () => {
      const offered = await harnessOfferedModels(
        { cfg, row: row({ effort: "max", model: small().ref }) },
        deps({ catalogueEfforts: () => ["low", "high"] }),
      );

      expect(offered.automaticEfforts).toEqual(["low", "high"]);
    });
  });

  it("names nothing it cannot read, and does not throw", async () => {
    const offered = await harnessOfferedModels(
      { cfg, row: row() },
      deps({
        arcModels: vi.fn(async () => {
          throw new Error("the endpoint is down");
        }),
        routeModel: async () => undefined,
      }),
    );

    expect(offered.models).toEqual([]);
    expect(offered.automatic).toBeUndefined();
  });

  it("asks about the agent, not a chat: nothing is read from a session", async () => {
    const reported = vi.fn(async (_key: string) => ({ available: ["opus"], current: "opus" }));
    const endpointAccess = vi.fn((_key: string) => undefined);

    await harnessOfferedModels({ cfg, row: row() }, deps({ reported, endpointAccess }));

    // The key no session holds, so a handle that happens to exist elsewhere cannot answer for it.
    const keys = [...reported.mock.calls, ...endpointAccess.mock.calls].map(([key]) => String(key));
    expect(new Set(keys)).toEqual(new Set(["agent:robin:acp:settings"]));
  });
});

describe("a default or allowed model Arc does not offer", () => {
  const offered = { models: ["anthropic/opus", "anthropic/sonnet"] };

  it("is refused, naming what is offered", () => {
    expect(offeredModelRefusal({ offered, changed: ["anthropic/haiku"], harnessName: "Claude Code" })).toBe(
      "anthropic/haiku is not offered to Claude Code through Arc. Offered: anthropic/opus, anthropic/sonnet.",
    );
    expect(offeredModelRefusal({ offered, changed: ["anthropic/opus", "x/y"], harnessName: "Claude Code" })).toBe(
      "x/y is not offered to Claude Code through Arc. Offered: anthropic/opus, anthropic/sonnet.",
    );
  });

  it("is no refusal for an offered model, or where the list is empty because nothing says what it offers", () => {
    expect(offeredModelRefusal({ offered, changed: ["anthropic/opus"], harnessName: "Claude Code" })).toBeUndefined();
    expect(
      offeredModelRefusal({ offered: { models: [] }, changed: ["any/thing"], harnessName: "Claude Code" }),
    ).toBeUndefined();
  });
});
