/**
 * The two joins of seam S10, driven through their real callers: the card
 * validator `ui_show` runs (with the real canon catalogue) refuses a bad
 * media handle before anything is stored, and the read RPCs (over the real
 * store) hand the reader URLs while the stored row keeps its handles.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migrateEasyDb } from "../easy-db/schema.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { createUiCardsHandlers, UI_CARDS_GET_METHOD, UI_CARDS_LIST_METHOD } from "./rpc.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord, ValidateCardStructure } from "./types.js";
import { createCardValidator, type ValidateDataModel } from "./validate.js";

const COMPONENTS = [
  { id: "root", component: "Column", children: ["pic", "face"] },
  { id: "pic", component: "Image", url: { path: "/pic" } },
  { id: "face", component: "Image", url: { path: "/face" } },
];

describe("ui_show's validator", () => {
  const validator = createCardValidator({
    validateCardStructure: validateCardStructure as unknown as ValidateCardStructure,
    validateDataModel: validateDataModel as unknown as ValidateDataModel,
    limits: LIMITS,
  });

  it("accepts handles and web pictures, and stores them as given", () => {
    const data = { pic: { workspace: "media/cat.png" }, face: { avatar: "main" } };
    const result = validator.validate({ spec: { components: COMPONENTS }, data });
    expect(result.ok).toBe(true);
    expect(result.ok && result.data).toEqual(data);
  });

  it("refuses a bad handle, located in the data, before anything is stored", () => {
    const result = validator.validate({
      spec: { components: COMPONENTS },
      data: { pic: { workspace: "../../devices/paired.json" }, face: "https://127.0.0.1/a.png" },
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        { path: "/data/pic", message: "the path may not step out of its folder" },
        { path: "/data/face", message: "the address is a raw IP", hint: "Use the site's own name." },
      ],
    });
  });
});

describe("ui.cards.get and ui.cards.list", () => {
  const SESSION = "agent:main:main";
  let store: UiInstancesStore;
  const previous: Record<string, string | undefined> = {};

  function card(uiId: string): CardRecord {
    return {
      version: "v0.9.1",
      catalogue: "easy-chat@1",
      uiId,
      sessionKey: SESSION,
      projectId: null,
      title: "T",
      spec: { components: COMPONENTS as CardRecord["spec"]["components"] },
      data: { pic: "https://cdn.example.org/a.png", face: { avatar: "main" } },
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "main",
      notes: null,
      createdAt: "t0",
      updatedAt: "t0",
      answeredEntryId: null,
    };
  }

  beforeEach(() => {
    for (const name of ["EASY_PUBLIC_URL", "EASY_GATEWAY_PUBLIC_URL"]) {
      previous[name] = process.env[name];
    }
    process.env.EASY_PUBLIC_URL = "https://ai.example.org";
    delete process.env.EASY_GATEWAY_PUBLIC_URL;
    const db = new DatabaseSync(":memory:");
    migrateEasyDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now: () => 0 });
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  async function call(method: string, params: Record<string, unknown>) {
    const handlers = createUiCardsHandlers({ runtime: () => ({ store, rebuild: () => null }), now: () => 0 });
    let answer: unknown;
    await handlers[method]?.({
      params,
      respond: ((ok: boolean, payload: unknown) => {
        answer = ok ? payload : undefined;
      }) as never,
      req: { type: "req", id: "1", method } as never,
      client: null,
      isWebchatConnect: () => false,
      context: {} as never,
    });
    return answer as { card?: CardRecord; cards?: CardRecord[] };
  }

  it("answer the reader URLs, and leave the stored row as it was", async () => {
    store.create(card("ui_aaaaaaaaaaaaaaaaaaaa"));
    const got = await call(UI_CARDS_GET_METHOD, { uiId: "ui_aaaaaaaaaaaaaaaaaaaa" });
    expect(got.card?.data).toEqual({
      pic: "https://cdn.example.org/a.png",
      face: "https://ai.example.org/__avatars__/main",
    });

    const listed = await call(UI_CARDS_LIST_METHOD, { sessionKey: SESSION });
    expect(listed.cards?.[0]?.data.face).toBe("https://ai.example.org/__avatars__/main");

    // The table still holds the handle, never a URL.
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")?.data).toEqual({
      pic: "https://cdn.example.org/a.png",
      face: { avatar: "main" },
    });
  });

  it("answer a missing card as before", async () => {
    expect(await call(UI_CARDS_GET_METHOD, { uiId: "ui_bbbbbbbbbbbbbbbbbbbb" })).toEqual({ card: null });
  });
});
