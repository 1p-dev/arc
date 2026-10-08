/**
 * The joins of seam S10, driven through their real callers: the card
 * validator `ui_show` runs (with the real canon catalogue) refuses a bad
 * media handle before anything is stored; `ui_update` (the real tool over the
 * real store) refuses one patched in, and re-applies the per-card cap; and the
 * read RPCs (over the real store) hand the reader URLs while the stored row
 * keeps its handles.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import { LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migrateEasyDb } from "../easy-db/schema.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { UI_UPDATE_MEDIA_MESSAGE } from "./build.js";
import { MEDIA_LIMITS } from "./media.js";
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

describe("ui_update", () => {
  const SESSION = "agent:main:main";
  const UI_ID = "ui_cccccccccccccccccccc";
  /** A row per hotel, each with a picture and the agent's face: two pictures per item. */
  const LIST_COMPONENTS = [
    { id: "root", component: "Column", children: { componentId: "row", path: "/hotels" } },
    { id: "row", component: "Row", children: ["photo", "host"] },
    { id: "photo", component: "Image", url: { path: "photo" } },
    { id: "host", component: "Image", url: { path: "host" } },
  ];
  const hotel = (n: number) => ({ photo: `https://cdn.example.org/${n}.jpg`, host: { avatar: "main" } });
  let store: UiInstancesStore;

  function show(spec: CardRecord["spec"]["components"], data: Record<string, unknown>): void {
    store.create({
      version: "v0.9.1",
      catalogue: "easy-chat@1",
      uiId: UI_ID,
      sessionKey: SESSION,
      projectId: null,
      title: "T",
      spec: { components: spec },
      data,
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
    });
  }

  async function update(patches: unknown[]): Promise<Record<string, unknown>> {
    // Cards built from components: the template refill is never reached.
    const refill = () => {
      throw new Error("a components card is never refilled");
    };
    const tool = buildUiUpdateTool({ sessionKey: SESSION, agentId: "main" } as never, {
      store,
      limits: LIMITS,
      refill,
    });
    const out = await tool.execute("call", { uiId: UI_ID, patches });
    return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
  }

  beforeEach(() => {
    const db = new DatabaseSync(":memory:");
    migrateEasyDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now: () => 0 });
  });

  it("takes a good handle patched in, and stores it as given (the control)", async () => {
    show(COMPONENTS as CardRecord["spec"]["components"], {
      pic: "https://cdn.example.org/a.png",
      face: { avatar: "main" },
    });
    const answer = await update([{ op: "set", path: "/pic", value: { workspace: "media/dog.png" } }]);
    expect(answer).toMatchObject({ uiId: UI_ID, revision: 2 });
    expect(store.get(UI_ID)?.data.pic).toEqual({ workspace: "media/dog.png" });
  });

  it("refuses a bad handle patched in, located at the patch, and leaves the card as it was", async () => {
    const data = { pic: "https://cdn.example.org/a.png", face: { avatar: "main" } };
    show(COMPONENTS as CardRecord["spec"]["components"], data);
    const answer = await update([
      { op: "set", path: "/face", value: { avatar: "main" } },
      { op: "set", path: "/pic", value: { workspace: "../../devices/paired.json" } },
    ]);
    expect(answer).toEqual({
      error: "ui_invalid",
      message: UI_UPDATE_MEDIA_MESSAGE,
      errors: [{ path: "/patches/1/value", message: "the path may not step out of its folder" }],
    });
    expect(store.get(UI_ID)).toMatchObject({ revision: 1, data });
  });

  it("locates a bad value inside a patched list at its place in the patch's value", async () => {
    show(LIST_COMPONENTS as CardRecord["spec"]["components"], { hotels: [hotel(0)] });
    const answer = await update([
      { op: "set", path: "/hotels", value: [hotel(0), { ...hotel(1), photo: "http://cdn.example.org/1.jpg" }] },
    ]);
    expect(answer).toMatchObject({ error: "ui_invalid", errors: [{ path: "/patches/0/value/1/photo" }] });
    expect(store.get(UI_ID)?.revision).toBe(1);
  });

  it("re-applies the per-card cap to what the patches add", async () => {
    const full = Array.from({ length: MEDIA_LIMITS.maxPerCard / 2 }, (_, n) => hotel(n));
    show(LIST_COMPONENTS as CardRecord["spec"]["components"], { hotels: full });
    // At the cap, a change to one picture is fine.
    expect(
      await update([{ op: "set", path: "/hotels/0/photo", value: "https://cdn.example.org/new.jpg" }]),
    ).toMatchObject({
      revision: 2,
    });
    const over = await update([{ op: "set", path: `/hotels/${full.length}`, value: hotel(full.length) }]);
    expect(over).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/patches/0/value/photo",
          message: `a card shows at most ${MEDIA_LIMITS.maxPerCard} pictures and sounds`,
        },
      ],
    });
    expect(store.get(UI_ID)?.revision).toBe(2);
  });
});
