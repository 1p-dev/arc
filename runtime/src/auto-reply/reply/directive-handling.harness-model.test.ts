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

function run(rawModelDirective: string | undefined, entry: SessionEntry | undefined = harnessChat()) {
  const stored = { current: entry ? structuredClone(entry) : undefined };
  const mutateEntry = vi.fn(
    async (params: { mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined }) => {
      const next = params.mutate(stored.current);
      if (next) {
        stored.current = next;
      }
      return next ?? stored.current ?? null;
    },
  );
  const sessionStore: Record<string, SessionEntry> = {};
  const reply = maybeHandleHarnessModelDirective(
    {
      cfg,
      sessionKey: KEY,
      sessionEntry: entry,
      sessionStore,
      storePath: "/store/sessions.json",
      directives: { hasModelDirective: true, ...(rawModelDirective ? { rawModelDirective } : {}) },
    },
    { readModels: vi.fn(async () => MODELS), mutateEntry: mutateEntry as never },
  );
  return { reply, stored, mutateEntry, entry };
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
    const { reply, mutateEntry } = run(undefined);
    expect((await reply)?.text).toBe(`This chat on Claude Code runs ${TOP.ref}. It can use: ${TOP.ref}, ${SMALL.ref}.`);
    expect(mutateEntry).not.toHaveBeenCalled();
  });

  it("leaves a chat Arc runs to the ordinary /model", async () => {
    const ordinary = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    expect(await run(SMALL.ref, ordinary).reply).toBeUndefined();
  });
});
