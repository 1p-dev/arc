import { describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import type { HarnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { maybeHandleHarnessModelDirective } from "./directive-handling.harness-model.js";

/**
 * Lane I gap 5 (21 Nov 2026): `/model` typed in a chat on a coding harness reached Arc's command layer and pinned the
 * chat by Arc's routing, leaving the harness on its model. It now takes the picker's check and write: the chat's list,
 * the session's model where the control plane reads it, and the chat's pin beside it.
 */

const cfg = {} as PlayerOneConfig;
const KEY = "agent:robin:acp:4f1c";
const TOP = fixtureModel("named-flagship");
const SMALL = fixtureModel("named-small");

const MODELS: HarnessChatModels = {
  agentId: "robin",
  harness: "claude",
  models: [TOP.ref, SMALL.ref],
  source: "arc",
  running: TOP.ref,
  agentDefault: TOP.ref,
};

function harnessChat(): SessionEntry {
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
      runtimeOptions: { model: TOP.ref },
    },
  } as SessionEntry;
}

function run(
  rawModelDirective: string | undefined,
  entry: SessionEntry | undefined = harnessChat(),
  readModels: (params: { entry?: SessionEntry }) => Promise<HarnessChatModels | undefined> = async () => MODELS,
) {
  // The store as the lock holds it: the row is read from here, inside the lock, not from the message's copy.
  const store: Record<string, SessionEntry> = entry ? { [KEY]: structuredClone(entry) } : {};
  const stored = {
    get current() {
      return store[KEY];
    },
  };
  const updateKeys = vi.fn(
    async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) => await params.mutate(store),
  );
  const reads = vi.fn(readModels);
  const reply = maybeHandleHarnessModelDirective(
    {
      cfg,
      sessionKey: KEY,
      sessionEntry: entry,
      sessionStore: {},
      storePath: "/store/sessions.json",
      directives: { hasModelDirective: true, ...(rawModelDirective ? { rawModelDirective } : {}) },
    },
    { readModels: reads as never, updateKeys: updateKeys as never },
  );
  return { reply, stored, updateKeys, reads, entry, store };
}

describe("/model typed in a chat on a coding harness", () => {
  it("sets the session's model and the chat's pin, under the store's lock, for a model of its list", async () => {
    const { reply, stored, entry } = run(SMALL.ref);
    expect((await reply)?.text).toBe(
      `Model set to ${SMALL.ref} for this chat on Claude Code: it takes it from its next turn.`,
    );
    expect(stored.current?.acp?.runtimeOptions?.model).toBe(SMALL.ref);
    expect(stored.current).toMatchObject({ providerOverride: SMALL.provider, modelOverride: SMALL.id });
    // The message's own copy of the row follows, so nothing later in its handling writes the old one back.
    expect(entry?.acp?.runtimeOptions?.model).toBe(SMALL.ref);
  });

  // Hostile: a model the chat may not use never reaches its session.
  it("refuses a model outside its list, naming the list, and writes nothing", async () => {
    const other = fixtureModel("api-flagship").ref;
    const { reply, stored } = run(other);
    expect((await reply)?.text).toContain(`${other} is not one of the models`);
    expect(stored.current?.acp?.runtimeOptions?.model).toBe(TOP.ref);
    expect(stored.current?.modelOverride).toBeUndefined();
  });

  it("says what the chat runs and may use, for /model alone", async () => {
    const { reply, updateKeys } = run(undefined);
    expect((await reply)?.text).toBe(`This chat on Claude Code runs ${TOP.ref}. It can use: ${TOP.ref}, ${SMALL.ref}.`);
    expect(updateKeys).not.toHaveBeenCalled();
  });

  // Review L3: the list is read inside the lock, from the row it changes, so a narrowing in between is not missed.
  it("reads the list inside the store's lock, from the row as the lock holds it", async () => {
    const narrowed = { ...MODELS, models: [TOP.ref] };
    const { reply, reads, stored } = run(SMALL.ref, harnessChat(), async ({ entry }) =>
      entry?.acp?.runtimeOptions?.model === TOP.ref ? narrowed : MODELS,
    );
    expect((await reply)?.text).toContain(`${SMALL.ref} is not one of the models`);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(stored.current?.acp?.runtimeOptions?.model).toBe(TOP.ref);
  });

  // Lane M's live check, 22 Nov 2026: a harness that keeps its model for a session says so, rather than list models.
  it("says a harness keeps its model for the session, for /model alone, and refuses another saying so", async () => {
    const fixed = { ...MODELS, models: [TOP.ref], modelFixed: true as const };
    const alone = run(undefined, harnessChat(), async () => fixed);
    expect((await alone.reply)?.text).toBe(
      `This chat on Claude Code runs ${TOP.ref}. Claude Code keeps that model for the whole session: start a new chat to use another.`,
    );
    const other = run(SMALL.ref, harnessChat(), async () => fixed);
    expect((await other.reply)?.text).toContain("keeps the model a session starts on for the whole session");
    expect(other.stored.current?.acp?.runtimeOptions?.model).toBe(TOP.ref);
  });

  it("leaves a chat Arc runs to the ordinary /model", async () => {
    const ordinary = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    expect(await run(SMALL.ref, ordinary).reply).toBeUndefined();
  });
});

/**
 * `/think` typed in a harness chat (Frank, 22 Nov 2026: effort for harness agents): Arc's own thinking level is not the
 * harness's, so it takes the picker's check and write too, against the levels the chat's model takes.
 */
describe("/think typed in a chat on a coding harness", () => {
  const EFFORTS: HarnessChatModels = {
    ...MODELS,
    efforts: { [TOP.ref]: ["low", "medium", "high"], [SMALL.ref]: ["low"] },
    effortLevels: ["low", "medium", "high"],
  };

  function think(level: string | undefined, model?: string) {
    const store: Record<string, SessionEntry> = { [KEY]: harnessChat() };
    const updateKeys = vi.fn(
      async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) =>
        await params.mutate(store),
    );
    const reply = maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: {
          hasModelDirective: model !== undefined,
          ...(model ? { rawModelDirective: model } : {}),
          hasThinkDirective: true,
          ...(level ? { rawThinkLevel: level } : {}),
        },
      },
      { readModels: (async () => EFFORTS) as never, updateKeys: updateKeys as never },
    );
    return { reply, store, updateKeys };
  }

  it("sets the session's effort where its control plane reads it, for a level its model takes", async () => {
    const { reply, store } = think("high");
    expect((await reply)?.text).toBe(
      "Effort set to high for this chat on Claude Code: it takes it from its next turn.",
    );
    expect(store[KEY]?.acp?.runtimeOptions?.backendExtras).toEqual({ thought_level: "high" });
    expect(store[KEY]?.thinkingLevel).toBeUndefined();
  });

  // Hostile: a level the model does not take never reaches its session.
  it("refuses a level its model does not take, naming the levels, and writes nothing", async () => {
    const { reply, store } = think("max");
    expect((await reply)?.text).toContain("max is not one of the levels");
    expect(store[KEY]?.acp?.runtimeOptions?.backendExtras).toBeUndefined();
  });

  it("checks a level named with /model against the new model", async () => {
    const { reply, store } = think("low", SMALL.ref);
    expect((await reply)?.text).toBe(
      `Model set to ${SMALL.ref} and effort to low for this chat on Claude Code: it takes them from its next turn.`,
    );
    expect(store[KEY]?.acp?.runtimeOptions).toMatchObject({
      model: SMALL.ref,
      backendExtras: { thought_level: "low" },
    });
  });

  it("says the levels the chat's model takes, for /think alone", async () => {
    const { reply, updateKeys } = think(undefined);
    expect((await reply)?.text).toContain("Its effort levels: low, medium, high.");
    expect(updateKeys).not.toHaveBeenCalled();
  });
});
