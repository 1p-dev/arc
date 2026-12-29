import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import { harnessChatModelRef, harnessChatModelRefusal } from "./chat-model-check.js";
import {
  type HarnessChatModels,
  type HarnessChatModelsDeps,
  harnessChatModels,
  harnessTurnModel,
} from "./chat-models.js";

/**
 * The models a chat with a harness may use, which the composer's picker offers and every change of its model is
 * checked against: the agent's own list first, else what Arc's endpoint serves its harness, by its session's key, its
 * agent's default model or its routing profile. Every harness runs through Arc (Frank, 22 Nov 2026), so nothing is
 * read from a harness's own login. And the model a harness reply was written on, for its footer.
 */

useFixtureCatalogue();

const cfg = {} as PlayerOneConfig;
const KEY = "agent:robin:acp:4f1c";

// The fixture's rows Claude Code has names for (`harnessNames`), as the real Anthropic rows have.
const top = () => fixtureModel("named-flagship");
const small = () => fixtureModel("named-small");
const alias = (model: ReturnType<typeof fixtureModel>) => model.row.harnessNames?.claude ?? "";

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

function acpEntry(acp: Partial<NonNullable<SessionEntry["acp"]>> = {}): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: KEY,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
      ...acp,
    },
  } as SessionEntry;
}

describe("a harness chat's models", () => {
  it("is the agent's own list when it names one", async () => {
    const using = deps({ row: () => row({ models: [small().ref], model: small().ref }) });
    const models = await harnessChatModels({ cfg, sessionKey: KEY }, using);
    expect(models).toMatchObject({
      agentId: "robin",
      harness: "claude",
      models: [small().ref],
      source: "agent",
      agentDefault: small().ref,
    });
    expect(using.arcModels).not.toHaveBeenCalled();
  });

  it("is what the endpoint serves the harness from the agent's default model's provider", async () => {
    const using = deps({ row: () => row({ model: top().ref }) });
    const models = await harnessChatModels({ cfg, sessionKey: KEY }, using);
    expect(models).toMatchObject({ models: [top().ref, small().ref], source: "arc", agentDefault: top().ref });
    expect(using.arcModels).toHaveBeenCalledWith({ harness: "claude", cfg, pinned: top().ref, sessionKey: KEY });
  });

  it("is what the pool given for a chat not made yet is served", async () => {
    const using = deps();
    const poolScope = { agentId: "robin", sessionPoolId: "starter-pool", sessionPoolAssignedBy: "inherited" as const };
    await harnessChatModels({ cfg, sessionKey: KEY, poolScope }, using);
    expect(using.arcModels).toHaveBeenCalledWith(expect.objectContaining({ poolScope }));
  });

  it("is what the open session's key is served, its route being fixed for its life", async () => {
    const using = deps({
      row: () => row(),
      endpointAccess: () => ({ token: "t", endpoints: {}, models: served(small()) }),
      reported: async () => ({ available: [alias(top()), alias(small())], current: alias(small()) }),
    });
    const models = await harnessChatModels({ cfg, sessionKey: KEY, entry: acpEntry() }, using);
    // Even though arcModels is asked for fresh entryAccounts (keepBinding), the open session's models stay fixed to its key.
    expect(models).toMatchObject({ models: [small().ref], source: "arc", running: small().ref });
  });

  it("is what the agent's routing profile serves, its first model the chat's default when no model is set", async () => {
    const using = deps({
      row: () => row({ routingProfile: "gpt-coding" }),
      arcModels: vi.fn(async () => served(small(), top())),
    });
    const models = await harnessChatModels({ cfg, sessionKey: KEY }, using);
    expect(models).toMatchObject({ models: [small().ref, top().ref], source: "arc", agentDefault: small().ref });
    expect(using.arcModels).toHaveBeenCalledWith({ harness: "claude", cfg, profile: "gpt-coding", sessionKey: KEY });
  });

  // Every harness runs through Arc: what a harness reports of its own login's models widens nothing.
  it("is never the models the harness reports beyond what the endpoint serves it", async () => {
    const using = deps({
      endpointAccess: () => ({ token: "t", endpoints: {}, models: served(small()) }),
      reported: async () => ({ available: [alias(top()), alias(small())], current: alias(small()) }),
    });
    const models = await harnessChatModels({ cfg, sessionKey: KEY, entry: acpEntry() }, using);
    expect(models?.models).toEqual([small().ref]);
  });

  it("names what the session runs: what its harness reports, else what was recorded, else what it was set to", async () => {
    const access = () => ({ token: "t", endpoints: {}, models: served(top(), small()) });
    const reportedNow = deps({
      endpointAccess: access,
      reported: async () => ({ available: [], current: alias(small()) }),
    });
    const recordedOnly = deps({ endpointAccess: access });
    const entry = acpEntry({ currentModel: alias(top()), runtimeOptions: { model: small().ref } });
    expect((await harnessChatModels({ cfg, sessionKey: KEY, entry }, reportedNow))?.running).toBe(small().ref);
    expect((await harnessChatModels({ cfg, sessionKey: KEY, entry }, recordedOnly))?.running).toBe(top().ref);
    const setOnly = acpEntry({ runtimeOptions: { model: small().ref } });
    expect((await harnessChatModels({ cfg, sessionKey: KEY, entry: setOnly }, recordedOnly))?.running).toBe(
      small().ref,
    );
  });

  it("resolves a harness main slot alias (Claude Code default) from the endpoint when no seat key is held in memory", async () => {
    const ordinaryKey = "agent:scout:aa:4f1c";
    const entry = acpEntry({ currentModel: "default" });
    const using = deps({
      row: () => undefined,
      endpointAccess: () => undefined,
      arcModels: vi.fn(async () => served(top(), small())),
    });
    const resolved = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, using);
    expect(resolved?.running).toBe(top().ref);
    expect(resolved?.agentDefault).toBe(top().ref);

    // Fails closed when the endpoint cannot be read, and never fabricates `running` when nothing recorded a model.
    const unreadable = deps({
      row: () => undefined,
      endpointAccess: () => undefined,
      arcModels: async () => Promise.reject(new Error("endpoint list down")),
    });
    expect((await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, unreadable))?.running).toBeUndefined();
    expect(
      (await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry: acpEntry() }, using))?.running,
    ).toBeUndefined();
  });

  it("passes routing entry accounts on from the endpoint following entriesOfKey and entryHoldOf precedence", async () => {
    const ordinaryKey = "agent:scout:aa:4f1c";
    const entry = acpEntry({ currentModel: "default" });
    const withNamed = deps({
      row: () => undefined,
      endpointAccess: () => undefined,
      arcModels: vi.fn(async () => ({
        ...served(top(), small()),
        entryAccounts: [
          { model: top().ref, profileId: `${top().provider}:first` },
          { model: top().ref, profileId: `${top().provider}:second` },
        ],
      })),
    });
    const res = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, withNamed);
    // First named entry wins for top(), and small() (same provider, no entry of its own) falls back to own (top()).
    expect(res?.entryAccounts).toEqual({
      [top().ref]: `${top().provider}:first`,
      [small().ref]: `${top().provider}:first`,
    });

    // When the first entry for a model names no account, a later named entry for that model does not hold it.
    const unpinnedFirst = deps({
      row: () => undefined,
      endpointAccess: () => undefined,
      arcModels: vi.fn(async () => ({
        ...served(top(), small()),
        entryAccounts: [
          { model: top().ref },
          { model: top().ref, profileId: `${top().provider}:later` },
          { model: small().ref, profileId: `${small().provider}:small-acct` },
        ],
      })),
    });
    const res2 = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, unpinnedFirst);
    expect(res2?.entryAccounts).toEqual({
      [small().ref]: `${small().provider}:small-acct`,
    });

    // Keeps a held seat key's entryAccounts when the refreshed profile no longer lists the bound model.
    const liveKey = deps({
      row: () => undefined,
      endpointAccess: () => ({
        token: "t",
        endpoints: {},
        models: {
          ...served(top(), small()),
          entryAccounts: [{ model: top().ref, profileId: `${top().provider}:live` }],
        },
      }),
    });
    const res3 = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, liveKey);
    expect(res3?.entryAccounts).toEqual({
      [top().ref]: `${top().provider}:live`,
      [small().ref]: `${top().provider}:live`,
    });
    expect(liveKey.arcModels).toHaveBeenCalledTimes(1);

    // Omitted when no entry names an account.
    expect(
      (await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, deps({ row: () => undefined })))?.entryAccounts,
    ).toBeUndefined();
  });

  it("refreshes entryAccounts for a chat holding a seat key by keepBinding's rule", async () => {
    const ordinaryKey = "agent:scout:aa:4f1c";
    const entry = acpEntry({ currentModel: "default" });
    const boundWith = (entryAccounts: Array<{ model: string; profileId?: string }>) => ({
      token: "t",
      endpoints: {},
      models: { ...served(top()), profile: "coding", entryAccounts },
    });

    // 1. opus@A edited to opus@B: fresh B wins, while the held key's served model list stays fixed.
    const edited = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
      arcModels: vi.fn(async () => ({
        ...served(top(), small()),
        entryAccounts: [{ model: top().ref, profileId: `${top().provider}:b` }],
      })),
    });
    const editedRes = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, edited);
    expect(editedRes?.models).toEqual([top().ref]);
    expect(editedRes?.entryAccounts).toEqual({ [top().ref]: `${top().provider}:b` });
    expect(edited.arcModels).toHaveBeenCalledWith(expect.objectContaining({ profile: "coding" }));

    // 2. opus (no account) edited to opus@B: fresh B takes effect.
    const addedAccount = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref }]),
      arcModels: vi.fn(async () => ({
        ...served(top()),
        entryAccounts: [{ model: top().ref, profileId: `${top().provider}:b` }],
      })),
    });
    expect((await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, addedAccount))?.entryAccounts).toEqual({
      [top().ref]: `${top().provider}:b`,
    });

    // 3. opus@A edited to opus (account removed from entry): entryAccounts cleared.
    const clearedAccount = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
      arcModels: vi.fn(async () => ({
        ...served(top()),
        entryAccounts: [{ model: top().ref }],
      })),
    });
    expect(
      (await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, clearedAccount))?.entryAccounts,
    ).toBeUndefined();

    // 4. Entry for bound's model removed from profile: keepBinding keeps bound's entries.
    const removedFromProfile = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
      arcModels: vi.fn(async () => ({
        ...served(small()),
        entryAccounts: [{ model: small().ref, profileId: `${small().provider}:other` }],
      })),
    });
    expect(
      (await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, removedFromProfile))?.entryAccounts,
    ).toEqual({ [top().ref]: `${top().provider}:a` });

    // 5. Removed account on bound's own entry is kept, while a later removed entry bound never had is filtered out.
    const withRemoved = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
      arcModels: vi.fn(async () => ({
        ...served(top()),
        entryAccounts: [
          { model: top().ref, profileId: `${top().provider}:a`, removed: true as const },
          { model: "other-prov/gone-model", profileId: "other-prov:gone", removed: true as const },
        ],
      })),
    });
    expect((await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, withRemoved))?.entryAccounts).toEqual({
      [top().ref]: `${top().provider}:a`,
    });

    // 6. Chat pinned to its own model while holding a key: keepBinding drops routing entries (ownModel=true).
    const pinnedChat = acpEntry({ runtimeOptions: { model: small().ref } });
    const pinnedDeps = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
    });
    const pinnedRes = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry: pinnedChat }, pinnedDeps);
    expect(pinnedRes?.entryAccounts).toBeUndefined();
    expect(pinnedDeps.arcModels).not.toHaveBeenCalled();

    // 7. Refresh fails while holding a key on a routing profile: fails closed with routeUnreadable: true.
    const failedRefresh = deps({
      row: () => undefined,
      endpointAccess: () => boundWith([{ model: top().ref, profileId: `${top().provider}:a` }]),
      arcModels: vi.fn(async () => {
        throw new Error("routing store unreadable");
      }),
    });
    const failedRes = await harnessChatModels({ cfg, sessionKey: ordinaryKey, entry }, failedRefresh);
    expect(failedRes?.routeUnreadable).toBe(true);
  });

  it("is nothing for a chat that runs on no harness", async () => {
    const none = deps({ row: () => undefined });
    expect(await harnessChatModels({ cfg, sessionKey: "agent:robin:aa:4f1c" }, none)).toBeUndefined();
    expect(await harnessChatModels({ cfg, sessionKey: KEY }, none)).toBeUndefined();
  });

  // Review M2: a failed read of the agent's row never falls through to a wider list than the operator's own.
  it("is unreadable, not the endpoint's or the catalogue's, when the agent's row cannot be read", async () => {
    const using = deps({
      row: () => {
        throw new Error("database is locked");
      },
    });
    const models = await harnessChatModels({ cfg, sessionKey: KEY, entry: acpEntry() }, using);
    expect(models).toMatchObject({ harness: "claude", models: [], source: "unreadable" });
    expect(using.arcModels).not.toHaveBeenCalled();
  });

  it("costs the picker nothing but its list when a read fails", async () => {
    const using = deps({
      row: () => row(),
      arcModels: async () => Promise.reject(new Error("endpoint list down")),
      poolProviders: async () => Promise.reject(new Error("routing table unreadable")),
      reported: async () => Promise.reject(new Error("no handle")),
    });
    expect(await harnessChatModels({ cfg, sessionKey: KEY }, using)).toMatchObject({
      models: [],
      source: "unreadable",
    });
  });
});

// Lane M's live check, 22 Nov 2026: GitHub Copilot CLI on Arc's accounts runs one model per session, and a pick of
// another fell back cleanly and did nothing. A harness whose definition says it keeps its model for a session offers an
// open chat only the model it runs, and says why it takes no other; a new chat still picks its first.
describe("a harness that keeps its model for a session", () => {
  const copilotRow = () => defaultAgentHarnessRow("robin", "copilot");
  const copilotChat = (model?: string) =>
    ({
      ...acpEntry({ agent: "copilot", ...(model ? { runtimeOptions: { model } } : {}) }),
    }) as SessionEntry;

  it("offers an open chat only the model it runs, and a new chat the whole list", async () => {
    const using = deps({ row: copilotRow, arcModels: vi.fn(async () => served(top(), small())) });
    const open = await harnessChatModels({ cfg, sessionKey: KEY, entry: copilotChat(small().ref) }, using);
    expect(open).toMatchObject({ harness: "copilot", models: [small().ref], modelFixed: true });
    const fresh = await harnessChatModels({ cfg, sessionKey: KEY }, using);
    expect(fresh?.models).toEqual([top().ref, small().ref]);
    expect(fresh?.modelFixed).toBeUndefined();
  });

  it("refuses another model for an open chat, saying the harness keeps its model for the session", async () => {
    const using = deps({ row: copilotRow, arcModels: vi.fn(async () => served(top(), small())) });
    const open = await harnessChatModels({ cfg, sessionKey: KEY, entry: copilotChat(small().ref) }, using);
    expect(open && harnessChatModelRefusal(open, top().ref)).toBe(
      `Model not changed: GitHub Copilot CLI keeps the model a session starts on for the whole session, here ${small().ref}. Start a new chat to use another.`,
    );
    expect(open && harnessChatModelRefusal(open, small().ref)).toBeUndefined();
  });

  it("leaves every other harness's open chat its whole list", async () => {
    const using = deps({ row: () => row() });
    const open = await harnessChatModels(
      { cfg, sessionKey: KEY, entry: acpEntry({ runtimeOptions: { model: small().ref } }) },
      using,
    );
    expect(open?.models).toEqual([top().ref, small().ref]);
    expect(open?.modelFixed).toBeUndefined();
  });
});

describe("a change of a harness chat's model", () => {
  const models = (): HarnessChatModels => ({
    agentId: "robin",
    harness: "claude",
    models: [top().ref, small().ref],
    source: "arc",
  });

  it("may name any model of its list", () => {
    expect(harnessChatModelRefusal(models(), small().ref)).toBeUndefined();
  });

  // Hostile: a model the agent may not use, or one its account cannot serve, is refused by name.
  it("is refused for a model outside its list, naming the list", () => {
    const other = fixtureModel("api-flagship").ref;
    expect(harnessChatModelRefusal(models(), other)).toBe(
      `Model not changed: ${other} is not one of the models this chat on Claude Code can use (${top().ref}, ${small().ref}).`,
    );
  });

  it("reads a bare id as the one model of its list it names, and refuses a name that is none of them", () => {
    expect(harnessChatModelRef(models(), small().id)).toBe(small().ref);
    expect(harnessChatModelRefusal(models(), harnessChatModelRef(models(), alias(small())))).toContain(
      "provider/model",
    );
  });

  // The security review of lane I, M2: an empty list takes nothing on trust.
  it("takes no model when its list is empty or could not be read", () => {
    expect(harnessChatModelRefusal({ ...models(), models: [], source: "none" }, top().ref)).toContain(
      "no models to choose from",
    );
    expect(harnessChatModelRefusal({ ...models(), models: [], source: "unreadable" }, top().ref)).toContain(
      "cannot be read now",
    );
  });

  it("shows bare model names in model-change refusals when listed entries carry trailing account suffixes", () => {
    const pinnedTop = `${top().ref}@anthropic:work`;
    const pinnedSmall = `${small().ref}@anthropic:kept`;
    const other = fixtureModel("api-flagship").ref;

    const listRefusal = harnessChatModelRefusal({ ...models(), models: [pinnedTop, pinnedSmall] }, other);
    expect(listRefusal).toBe(
      `Model not changed: ${other} is not one of the models this chat on Claude Code can use (${top().ref}, ${small().ref}).`,
    );
    expect(listRefusal).not.toContain("@anthropic:");

    const fixedRefusal = harnessChatModelRefusal({ ...models(), models: [pinnedSmall], modelFixed: true }, top().ref);
    expect(fixedRefusal).toContain(`here ${small().ref}.`);
    expect(fixedRefusal).not.toContain("@anthropic:");
  });
});

describe("the model a harness reply was written on", () => {
  const access = () => ({ token: "t", endpoints: {}, models: served(top(), small()) });

  it("is the one its harness reports now, as a catalogue ref", async () => {
    const using = deps({ endpointAccess: access, reported: async () => ({ available: [], current: alias(small()) }) });
    expect(await harnessTurnModel({ cfg, sessionKey: KEY, meta: acpEntry().acp }, using)).toEqual({
      provider: small().provider,
      model: small().id,
    });
  });

  it("else the one recorded as current, else the one the session was set to", async () => {
    const using = deps({ endpointAccess: access });
    expect(
      await harnessTurnModel({ cfg, sessionKey: KEY, meta: acpEntry({ currentModel: alias(top()) }).acp }, using),
    ).toEqual({ provider: top().provider, model: top().id });
    expect(
      await harnessTurnModel(
        { cfg, sessionKey: KEY, meta: acpEntry({ runtimeOptions: { model: small().ref } }).acp },
        using,
      ),
    ).toEqual({ provider: small().provider, model: small().id });
  });

  it("is nothing when no model is known, so the row keeps its placeholder", async () => {
    expect(await harnessTurnModel({ cfg, sessionKey: KEY, meta: acpEntry().acp }, deps())).toBeUndefined();
    expect(await harnessTurnModel({ cfg, sessionKey: KEY, meta: undefined }, deps())).toBeUndefined();
  });

  it("uses the session's recorded sessionTarget harness (or start-time harness) instead of the agent row's default harness", async () => {
    const arcModels = vi.fn(async () => served(top(), small()));
    const using = deps({ row: () => row({ harness: "claude" }), arcModels });
    const built = createSessionTarget({
      sessionKey: KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const switchedEntry: SessionEntry = {
      ...acpEntry({ agent: "codex" }),
      sessionTarget: built.target,
    };
    const fromRecorded = await harnessChatModels({ cfg, sessionKey: KEY, entry: switchedEntry }, using);
    expect(fromRecorded?.harness).toBe("codex");
    expect(arcModels).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex" }));

    arcModels.mockClear();
    const fromStart = await harnessChatModels({ cfg, sessionKey: KEY, harness: "codex" }, using);
    expect(fromStart?.harness).toBe("codex");
    expect(arcModels).toHaveBeenCalledWith(expect.objectContaining({ harness: "codex" }));
  });
});
