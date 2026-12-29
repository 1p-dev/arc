import { describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import type { HarnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { maybeHandleHarnessModelDirective } from "./directive-handling.harness-model.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";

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
    { readModels: reads as never, updateKeys: updateKeys as never, accountRefusal: async () => undefined },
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

  it("shows bare model names for /model alone when listed entries carry trailing account suffixes", async () => {
    const pinnedTop = `${TOP.ref}@anthropic:work`;
    const pinnedSmall = `${SMALL.ref}@anthropic:kept`;
    const { reply, updateKeys } = run(undefined, harnessChat(), async () => ({
      ...MODELS,
      models: [pinnedTop, pinnedSmall],
      running: pinnedTop,
      agentDefault: pinnedTop,
    }));
    const text = (await reply)?.text;
    expect(text).toBe(`This chat on Claude Code runs ${TOP.ref}. It can use: ${TOP.ref}, ${SMALL.ref}.`);
    expect(text).not.toContain("@anthropic:");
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

/** The message goes through the real parser, so the account is split off as it is for a typed one. */
describe("/model with an account typed in a chat on a coding harness", () => {
  const MODELS_WITH_EFFORT: HarnessChatModels = {
    ...MODELS,
    efforts: { [TOP.ref]: ["low", "high"], [SMALL.ref]: ["low", "high"] },
    effortLevels: ["low", "high"],
  };

  function send(
    message: string,
    options: {
      harness?: string;
      models?: HarnessChatModels;
      initiatedBy?: "agent";
      fromOperator?: boolean;
      accountRefusal?: string;
    } = {},
  ) {
    const entry = harnessChat();
    if (options.harness && entry.acp) {
      entry.acp.agent = options.harness;
    }
    const store: Record<string, SessionEntry> = { [KEY]: structuredClone(entry) };
    const updateKeys = vi.fn(
      async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) =>
        await params.mutate(store),
    );
    const readModels = vi.fn(async () => options.models ?? MODELS_WITH_EFFORT);
    const accountRefusal = vi.fn(async () => options.accountRefusal);
    const reply = maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: entry,
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives(message),
        ...(options.initiatedBy ? { initiatedBy: options.initiatedBy } : {}),
        fromOperator: options.fromOperator ?? true,
      },
      { readModels: readModels as never, updateKeys: updateKeys as never, accountRefusal },
    );
    return { reply, entry, store, updateKeys, accountRefusal };
  }

  it.each([
    ["alone", `/model ${SMALL.ref}@anthropic:work`],
    ["with a /think", `/model ${SMALL.ref}@anthropic:work /think high`],
    ["on a router's account", `/model ${SMALL.ref}@anthropic:via:cliproxy:a2`],
  ])("is refused %s, writes nothing, and ends with the command that sets the model", async (_label, message) => {
    const { reply, entry, store, updateKeys } = send(message, { harness: "codex" });
    expect((await reply)?.text).toBe(
      `Nothing was changed: a chat on Codex can't be set to one account. Its accounts come from its account pool (Admin, Harnesses). To change only the model, send /model ${SMALL.ref}`,
    );
    expect(updateKeys).not.toHaveBeenCalled();
    expect(store[KEY]?.modelOverride).toBeUndefined();
    expect(store[KEY]).not.toHaveProperty("authProfileOverride");
    expect(entry.modelOverride).toBeUndefined();
  });

  it("sets the model and the account on Claude Code, and names both", async () => {
    const { reply, entry, store, accountRefusal } = send(`/model ${SMALL.ref}@anthropic:work`);
    expect((await reply)?.text).toBe(
      `Model set to ${SMALL.ref} with account anthropic:work for this chat on Claude Code: it takes them from its next turn.`,
    );
    expect(accountRefusal).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: KEY, ref: SMALL.ref, account: "anthropic:work" }),
    );
    // The session is given the model alone; the account is the chat's pin beside it.
    expect(store[KEY]?.acp?.runtimeOptions?.model).toBe(SMALL.ref);
    for (const row of [store[KEY], entry]) {
      expect(row).toMatchObject({
        providerOverride: SMALL.provider,
        modelOverride: SMALL.id,
        authProfileOverride: "anthropic:work",
        authProfileOverrideSource: "user",
      });
    }
  });

  it("writes nothing when the chat's pool cannot use the account", async () => {
    const { reply, store } = send(`/model ${SMALL.ref}@anthropic:other /think high`, {
      accountRefusal: "Nothing was changed: not in the pool.",
    });
    expect((await reply)?.text).toBe("Nothing was changed: not in the pool.");
    expect(store[KEY]).toEqual(harnessChat());
  });

  it.each([
    ["an agent", { initiatedBy: "agent" as const, fromOperator: false }],
    ["a person who is not the operator", { fromOperator: false }],
  ])("takes no account from %s", async (_label, sender) => {
    const { reply, updateKeys } = send(`/model ${SMALL.ref}@anthropic:work`, sender);
    expect((await reply)?.text).toContain("only the operator can name the account");
    expect(updateKeys).not.toHaveBeenCalled();
  });

  it("ends the chat's account when a model is set without one, and says so", async () => {
    const first = send(`/model ${SMALL.ref}@anthropic:work`);
    await first.reply;
    const row = first.store[KEY];
    const updateKeys = async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) =>
      await params.mutate(first.store);
    const reply = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: structuredClone(row),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives(`/model ${TOP.ref}`),
      },
      {
        readModels: (async () => MODELS_WITH_EFFORT) as never,
        updateKeys: updateKeys as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(first.store[KEY]?.acp?.runtimeOptions?.model).toBe(TOP.ref);
    expect(first.store[KEY]?.authProfileOverride).toBeUndefined();
    expect(reply?.text).toContain("no longer applies: its pool's accounts pay now");
  });

  it("names the harness's own sign-in, not a pool, for a harness that runs on one", async () => {
    const { reply, updateKeys } = send(`/model ${SMALL.ref}@anthropic:work`, { harness: "antigravity" });
    expect((await reply)?.text).toBe(
      `Nothing was changed: this chat runs on Antigravity CLI's own sign-in, so it can't be set to an account. To change only the model, send /model ${SMALL.ref}`,
    );
    expect(updateKeys).not.toHaveBeenCalled();
  });

  it("points to a new chat for a harness that keeps one model for the session", async () => {
    const { reply, updateKeys } = send(`/model ${SMALL.ref}@anthropic:work`, { harness: "copilot" });
    expect((await reply)?.text).toBe(
      "Nothing was changed: a chat on GitHub Copilot CLI can't be set to one account. Its accounts come from its account pool (Admin, Harnesses). GitHub Copilot CLI keeps its model for the whole session: start a new chat to use another.",
    );
    expect(updateKeys).not.toHaveBeenCalled();
  });

  it("sets a model whose own name contains an @", async () => {
    const dated = `${SMALL.ref}@20251001`;
    const { reply, store } = send(`/model ${dated}`, { models: { ...MODELS, models: [TOP.ref, dated] } });
    expect((await reply)?.text).toContain(`Model set to ${dated} for this chat on Claude Code`);
    expect(store[KEY]?.acp?.runtimeOptions?.model).toBe(dated);
  });

  it("sets the model and the effort when no account is named", async () => {
    const { reply, store } = send(`/model ${SMALL.ref} /think high`);
    expect((await reply)?.text).toContain(`Model set to ${SMALL.ref} and effort to high`);
    expect(store[KEY]?.acp?.runtimeOptions).toMatchObject({
      model: SMALL.ref,
      backendExtras: { thought_level: "high" },
    });
  });

  it("leaves a chat Arc runs to the ordinary /model, account included", async () => {
    const reply = maybeHandleHarnessModelDirective({
      cfg,
      sessionKey: KEY,
      sessionEntry: { sessionId: "s", updatedAt: 1 } as SessionEntry,
      sessionStore: {},
      storePath: "/store/sessions.json",
      directives: parseInlineDirectives(`/model ${SMALL.ref}@anthropic:work`),
    });
    expect(await reply).toBeUndefined();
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
      {
        readModels: (async () => EFFORTS) as never,
        updateKeys: updateKeys as never,
        accountRefusal: async () => undefined,
      },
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

describe("harness /model directive account hiding", () => {
  it("omits named account, pool-transition note, and detailed account/pin refusals when hideAccount is true", async () => {
    // 1. Named account set with hideAccount: true still writes the pick but omits "with account ..." from reply.
    const store1: Record<string, SessionEntry> = { [KEY]: harnessChat() };
    const reply1 = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives(`/model ${SMALL.ref}@anthropic:work`),
        fromOperator: true,
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: (async (p: { mutate: (s: Record<string, SessionEntry>) => Promise<unknown> }) =>
          await p.mutate(store1)) as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(reply1?.text).toBe(
      `Model set to ${SMALL.ref} for this chat on Claude Code: it takes it from its next turn.`,
    );
    expect(reply1?.text).not.toContain("anthropic:work");
    expect(reply1?.text).not.toContain("with account");

    // 2. Switching away from a named account with hideAccount: true omits pickedAccountEnd ("its pool's accounts pay now").
    const reply2 = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: structuredClone(store1[KEY]),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives(`/model ${TOP.ref}`),
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: (async (p: { mutate: (s: Record<string, SessionEntry>) => Promise<unknown> }) =>
          await p.mutate(store1)) as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(reply2?.text).toBe(`Model set to ${TOP.ref} for this chat on Claude Code: it takes it from its next turn.`);
    expect(reply2?.text).not.toContain("pool");
    expect(reply2?.text).not.toContain("no longer applies");

    // 3. accountRefusal is neutralized when hideAccount: true (no pool/account names).
    const store3: Record<string, SessionEntry> = { [KEY]: harnessChat() };
    const reply3 = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives(`/model ${SMALL.ref}@anthropic:work`),
        fromOperator: true,
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: (async (p: { mutate: (s: Record<string, SessionEntry>) => Promise<unknown> }) =>
          await p.mutate(store3)) as never,
        accountRefusal: async () => "Nothing was changed: Work Pool cannot use anthropic:work.",
      },
    );
    expect(reply3?.text).toBe("Model not changed: that account can't be used in this chat.");
    expect(reply3?.text).not.toContain("Work Pool");
    expect(reply3?.text).not.toContain("anthropic:work");

    // 4. pin-refused returns neutral refusal without pool/account detail when hideAccount: true, and full refusal when false.
    const pinRefusedUpdate = async () => ({
      harness: "claude",
      outcome: {
        kind: "pin-refused" as const,
        refusal: {
          candidate: "anthropic/claude-opus-4-6@anthropic:acme[prod]",
          message: "Can't switch: No account in VIP Pool for anthropic:acme[prod].",
        },
      },
    });
    const hiddenPin = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives("/model anthropic/claude-opus-4-6"),
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: pinRefusedUpdate as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(hiddenPin?.text).toBe(
      "Can't switch to `anthropic/claude-opus-4-6`: it can't be used in this chat. Pick another model.",
    );
    expect(hiddenPin?.text).not.toContain("VIP Pool");
    expect(hiddenPin?.text).not.toContain("acme");

    const ownerPin = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: parseInlineDirectives("/model anthropic/claude-opus-4-6"),
        hideAccount: false,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: pinRefusedUpdate as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(ownerPin?.text).toBe("Can't switch: No account in VIP Pool for anthropic:acme[prod].");

    // 5. Fallback raw model refs with @-scoped ids or bare @account strip profile suffixes when hideAccount is true.
    const appliedOnly = async () => ({ harness: "claude", outcome: { kind: "applied" as const } });
    const scoped = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: { hasModelDirective: true, rawModelDirective: "@cf/meta/llama-3@work" },
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: appliedOnly as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(scoped?.text).toContain("Model set to @cf/meta/llama-3 for this chat");
    expect(scoped?.text).not.toContain("@work");

    const bareAccount = await maybeHandleHarnessModelDirective(
      {
        cfg,
        sessionKey: KEY,
        sessionEntry: harnessChat(),
        sessionStore: {},
        storePath: "/store/sessions.json",
        directives: { hasModelDirective: true, rawModelDirective: "@work" },
        hideAccount: true,
      },
      {
        readModels: (async () => MODELS) as never,
        updateKeys: appliedOnly as never,
        accountRefusal: async () => undefined,
      },
    );
    expect(bareAccount?.text).toContain("Model set to the selected model for this chat");
    expect(bareAccount?.text).not.toContain("@work");
  });
});
