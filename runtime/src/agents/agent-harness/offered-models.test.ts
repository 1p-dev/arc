import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessChatModelsDeps } from "../harness-chat-model/chat-models.js";
import { harnessOfferedModels, offeredModelRefusal } from "./offered-models.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "./store.js";

/**
 * The models each account offers a harness agent, for its page's Model section: the chat picker's own function asked
 * about the agent as if it named no models and no default, so the page narrows what the picker would offer and the two
 * never disagree. And the refusal of a default or allowed model the account does not offer, which names what is.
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

describe("what each account offers a harness agent", () => {
  it("is what Arc's endpoint serves on Arc's accounts and the catalogue's rows on its own sign-in, whatever the agent allows", async () => {
    // The agent already narrowed its chats to one model and set a default: the page still needs the whole offer.
    const narrowed = row({ models: [small().ref], model: small().ref });

    const offered = await harnessOfferedModels({ cfg, row: narrowed }, deps());

    expect(offered.arc).toEqual([top().ref, small().ref]);
    expect(offered.own).toEqual(expect.arrayContaining([top().ref]));
    expect(offered.own.every((ref) => ref.startsWith(`${top().provider}/`))).toBe(true);
  });

  it("says what Automatic means now: the route's model, not the agent's own default", async () => {
    const offered = await harnessOfferedModels({ cfg, row: row({ model: small().ref }) }, deps());

    expect(offered.automatic).toBe(top().ref);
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

    expect(offered.arc).toEqual([]);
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

describe("a default or allowed model an account does not offer", () => {
  const offered = { arc: ["anthropic/opus", "anthropic/sonnet"], own: ["anthropic/haiku"] };

  it("is refused, naming what is offered, on the account it would run on", () => {
    expect(
      offeredModelRefusal({ account: "arc", offered, changed: ["anthropic/haiku"], harnessName: "Claude Code" }),
    ).toBe(
      "anthropic/haiku is not offered to Claude Code on Arc's accounts. Offered: anthropic/opus, anthropic/sonnet.",
    );
    expect(
      offeredModelRefusal({ account: "own", offered, changed: ["anthropic/opus", "x/y"], harnessName: "Claude Code" }),
    ).toBe("anthropic/opus, x/y are not offered to Claude Code on its own sign-in. Offered: anthropic/haiku.");
  });

  it("is no refusal for an offered model, or where the account's list is empty because nothing says what it offers", () => {
    expect(
      offeredModelRefusal({ account: "arc", offered, changed: ["anthropic/opus"], harnessName: "Claude Code" }),
    ).toBeUndefined();
    expect(
      offeredModelRefusal({
        account: "arc",
        offered: { arc: [], own: [] },
        changed: ["any/thing"],
        harnessName: "Claude Code",
      }),
    ).toBeUndefined();
  });
});
