// The offer's card exactly as the shipped `first-run-setup` skill writes it: the agent copies that JSON, so the skill and
// the code are held to each other here.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createUiTools, UI_SHOW_SHOWN_MESSAGE, UI_SHOW_WAITING_MESSAGE } from "../agents/tools/ui-show.js";
import { LIMITS as CANON_LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiResponseAcceptor } from "./accept.js";
import { projectCard } from "./channels/projection.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import { type CardLimits, OPEN_ADD_ACCOUNT_ACTION, type ValidateCardStructure } from "./types.js";

const SESSION = "agent:main:aa:onboarding";
const UI_ID = "ui_abcdefghijklmnopqrst";
const now = () => Date.UTC(2027, 0, 1, 12);

function shippedCard(): Record<string, unknown> {
  const skill = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../assets/skill-data/first-run-setup/SKILL.md"),
    "utf8",
  );
  const json = /```json\n([\s\S]*?)```/.exec(skill)?.[1];
  return JSON.parse(json ?? "null") as Record<string, unknown>;
}

describe("the card that offers to add an AI account", () => {
  let store: UiInstancesStore;

  beforeEach(() => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now });
  });

  const show = async (extra: Record<string, unknown> = {}) => {
    const { uiShow } = createUiTools({
      validate: validateCardStructure as unknown as ValidateCardStructure,
      validateDataModel,
      store,
      now,
      limits: CANON_LIMITS as unknown as CardLimits,
      catalogue: "player-one-chat@1",
      newId: () => UI_ID,
      checkWorkspaceLinks: async () => [],
    });
    const out = await uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat", runId: "r1" }).execute(
      "c",
      { ...shippedCard(), ...extra },
    );
    return JSON.parse(out.content[0].text) as Record<string, unknown>;
  };

  it.each([
    [{}, "shown", UI_SHOW_SHOWN_MESSAGE],
    [{ wait: true }, "waiting", UI_SHOW_WAITING_MESSAGE],
  ] as const)("is shown, and Not now answers it once, with %j", async (extra, status, message) => {
    expect(await show(extra)).toMatchObject({
      status,
      message,
      actions: [OPEN_ADD_ACCOUNT_ACTION],
      final: ["not_now"],
    });
    const accept = createUiResponseAcceptor({ store, now, limits: CANON_LIMITS as unknown as CardLimits });
    const press = (idempotencyKey: string) =>
      accept({
        uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "not_now", idempotencyKey },
        sessionKey: SESSION,
        operatorConnection: true,
        transcriptPath: null,
      });
    const first = press("p1");
    expect(first).toMatchObject({ ok: true, final: true });
    expect(first.ok && first.message.split("\n")[0]).toBe("Your own AI: not_now");
    expect(press("p2").ok).toBe(false);
  });

  it("says in plain words where to go on a channel, and never offers the window as a button there", async () => {
    await show();
    const stored = store.get(UI_ID)!;
    // As shipped it doesn't wait, so a channel gets its words and no buttons: the offer stands nowhere else.
    const shipped = projectCard(stored);
    expect(shipped.kind).toBe("display");
    expect(shipped.text).toContain("free trial");
    expect(shipped.text).toContain("ChatGPT");
    expect(shipped.text).toContain("Add AI account: in Arc, under Admin > Accounts");
    // Also when an agent makes the card wait, or the action a final one.
    const waiting = { ...stored, wait: true };
    for (const card of [waiting, { ...waiting, finalActions: [OPEN_ADD_ACCOUNT_ACTION, "not_now"] }]) {
      const projected = projectCard(card);
      expect(projected.text).toContain("Add AI account: in Arc, under Admin > Accounts");
      expect(projected.kind === "buttons" && projected.buttons.map((button) => button.label)).toEqual(["Not now"]);
    }
  });
});
