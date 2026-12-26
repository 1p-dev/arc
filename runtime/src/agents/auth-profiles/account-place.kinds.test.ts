import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeRoutingStore, readAllowedModelKeys, setModelSwitch, setRoutingDbPathForTests } from "../routing/store.js";
import { clearAccountPlace, confirmAccountPlaces, placeAccountForKind, setAccountPlace } from "./account-place.js";
import { resolveAuthProfileOrder } from "./order.js";
import { upsertAuthProfileWithLock } from "./profiles.js";
import {
  accountUsedFor,
  isPlaceStepOpen,
  newAccountPlacements,
  providerRoutability,
  readAccountPlace,
  servedKindsOfStoredProfile,
} from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const HOUR = 60 * 60 * 1000;
const CODEX = "openai-codex:me";
const KEY = "openai:key";
const KEY2 = "openai:other";

// mai's shape: a ChatGPT sign-in beside an OpenAI key (the plan covers chat, describing images and reading PDFs,
// and making images through the sign-in adapter; the key serves every kind OpenAI offers).
function chatGptAndKey(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CODEX]: { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: Date.now() + HOUR },
      [KEY]: { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
    },
    ...extra,
  };
}

describe("which kinds an account serves, one answer", () => {
  it("says a sign-in serves chat and what runs as chat, and making images where an adapter signs in", () => {
    const kinds = servedKindsOfStoredProfile(chatGptAndKey(), CODEX);
    expect(kinds).toEqual(expect.arrayContaining(["chat", "image-description", "pdf-reading", "image-generation"]));
    expect(kinds).not.toContain("judgement");
    expect(kinds).not.toContain("transcription");
  });

  it("says a key serves every kind its provider offers", () => {
    const kinds = servedKindsOfStoredProfile(chatGptAndKey(), KEY);
    expect(kinds).toEqual(
      expect.arrayContaining(["chat", "image-generation", "transcription", "spoken-replies", "embedding"]),
    );
  });
});

describe("one account, two kinds, two stored places, each honoured", () => {
  const store = chatGptAndKey({
    accountPlace: { [KEY]: "not_routable" },
    accountKindPlaces: { [KEY]: { places: { "spoken-replies": "routable" } } },
  });

  it("reads the place for the kind asked: off for chat, on for speech", () => {
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
    expect(readAccountPlace(store, KEY, "spoken-replies")).toBe("routable");
    // A kind the key's stored places have no entry for is one it gained after they were stored: held while it bills
    // (the coordinator's item 5, 2026-11-16).
    expect(readAccountPlace(store, KEY, "judgement")).toBe("not_routable");
  });

  it("serves the key for speech and keeps it out for chat, in the account order and the provider's answer", () => {
    expect(providerRoutability({ store, provider: "openai", kind: "chat" })).toMatchObject({ routable: false });
    expect(providerRoutability({ store, provider: "openai", kind: "spoken-replies" })).toEqual({ routable: true });
    // Two keys of one provider: the one placed out for a kind is left out of that kind's order only.
    const two = chatGptAndKey({
      profiles: {
        ...chatGptAndKey().profiles,
        [KEY2]: { type: "api_key", provider: "openai", key: "sk-2" }, // secret-scan-ok
      },
      accountPlace: { [KEY]: "not_routable" },
      accountKindPlaces: { [KEY2]: { places: { "spoken-replies": "not_routable" } } },
    });
    expect(resolveAuthProfileOrder({ store: two, provider: "openai", routableFor: "chat" })).toEqual([KEY2]);
    expect(resolveAuthProfileOrder({ store: two, provider: "openai", routableFor: "spoken-replies" })).toEqual([KEY]);
  });
});

describe("why each use is where it is, on the Used for answer", () => {
  it("says the plan covers a kind kept off, names the plan account, and gives the rule's deciding level", () => {
    const store = chatGptAndKey({
      accountPlace: { [KEY]: "not_routable" },
      accountKindPlaces: { [KEY]: { places: { transcription: "not_routable", "spoken-replies": "routable" } } },
    });
    const rows = new Map((accountUsedFor({ store, profileId: KEY }) ?? []).map((row) => [row.kind, row]));
    // Chat is off, and ChatGPT's plan covers it.
    expect(rows.get("chat")).toMatchObject({
      routable: false,
      decidedBy: "account",
      why: "plan_covers",
      coveredBy: [CODEX],
    });
    // Transcription is off, and no plan covers it: it was placed off.
    expect(rows.get("transcription")).toMatchObject({ routable: false, decidedBy: "account", why: "placed_off" });
    expect(rows.get("transcription")).not.toHaveProperty("coveredBy");
    // A use that is on says nothing of why, and nothing above the account decided it.
    expect(rows.get("spoken-replies")).toMatchObject({ routable: true, decidedBy: "nothing" });
    expect(rows.get("spoken-replies")).not.toHaveProperty("why");
  });

  it("names no plan account the operator switched off for the kind as covering it", () => {
    const store = chatGptAndKey({ accountPlace: { [KEY]: "not_routable", [CODEX]: "not_routable" } });
    const chat = (accountUsedFor({ store, profileId: KEY }) ?? []).find((row) => row.kind === "chat");
    expect(chat).toMatchObject({ routable: false, why: "placed_off" });
    expect(chat).not.toHaveProperty("coveredBy");
  });

  it("does not count a plan account switched off in Arc as covering any kind in Used for or last-step proposals (T-1210)", () => {
    const store = chatGptAndKey({
      arcUse: { [CODEX]: { allowed: false, by: "operator", at: "2026-12-10T12:00:00.000Z" } },
      accountPlace: { [KEY]: "not_routable" },
      accountKindPlaces: { [KEY]: { places: { "image-description": "not_routable" }, stepOpenAt: Date.now() } },
    });
    const rows = new Map((accountUsedFor({ store, profileId: KEY }) ?? []).map((row) => [row.kind, row]));
    expect(rows.get("chat")).toMatchObject({ proposed: "routable", held: true, why: "held" });
    expect(rows.get("chat")).not.toHaveProperty("coveredBy");
    expect(rows.get("image-description")).toMatchObject({ proposed: "routable", held: true, why: "held" });
    expect(rows.get("image-description")).not.toHaveProperty("coveredBy");
  });

  it("proposes chat routable when the only plan account is not_routable for chat, while keeping its other routable kinds covered (T-1210)", () => {
    const store = chatGptAndKey({
      accountPlace: { [KEY]: "not_routable", [CODEX]: "not_routable" },
      accountKindPlaces: { [KEY]: { places: { "image-description": "not_routable" }, stepOpenAt: Date.now() } },
    });
    const rows = new Map((accountUsedFor({ store, profileId: KEY }) ?? []).map((row) => [row.kind, row]));
    expect(rows.get("chat")).toMatchObject({ proposed: "routable", held: true, why: "held" });
    expect(rows.get("chat")).not.toHaveProperty("coveredBy");
    expect(rows.get("image-description")).toMatchObject({
      proposed: "not_routable",
      why: "plan_covers",
      coveredBy: [CODEX],
    });
  });

  it("says a use the last step holds is held, before anything a plan covers", () => {
    const store = chatGptAndKey({
      accountPlace: { [KEY]: "not_routable" },
      accountKindPlaces: { [KEY]: { places: { embedding: "not_routable" }, stepOpenAt: Date.now() } },
    });
    const rows = new Map((accountUsedFor({ store, profileId: KEY }) ?? []).map((row) => [row.kind, row]));
    expect(rows.get("embedding")).toMatchObject({ held: true, why: "held" });
    expect(rows.get("chat")).toMatchObject({ why: "plan_covers", coveredBy: [CODEX] });
  });
});

describe("where a key added now goes, for each kind it serves", () => {
  it("is off where the sign-in's plan covers the kind and on where it does not", () => {
    const placements = newAccountPlacements({ store: chatGptAndKey(), profileId: KEY });
    const byKind = Object.fromEntries(placements.map((placement) => [placement.kind, placement.place]));
    expect(byKind).toMatchObject({
      chat: "not_routable",
      "image-description": "not_routable",
      "pdf-reading": "not_routable",
      "image-generation": "not_routable",
      "spoken-replies": "routable",
      transcription: "routable",
      embedding: "routable",
    });
  });

  it("is routable for every kind when no plan covers any", () => {
    const keysOnly = chatGptAndKey();
    delete keysOnly.profiles[CODEX];
    expect(newAccountPlacements({ store: keysOnly, profileId: KEY }).every((p) => p.place === "routable")).toBe(true);
  });
});

describe("a place stored, switched, cascaded and confirmed, against a real credential store", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    setRoutingDbPathForTests(":memory:");
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-kind-places-"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles: { [CODEX]: chatGptAndKey().profiles[CODEX] } }),
      "utf8",
    );
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  const addKey = (options: { hold?: boolean; profileId?: string } = {}) =>
    upsertAuthProfileWithLock({
      profileId: options.profileId ?? KEY,
      credential: { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
      agentDir,
      ...(options.hold ? { holdBillingUses: true } : {}),
    });

  it("stores chat's place where it always was, and every other kind's beside it, once", async () => {
    await addKey();
    const store = ensureAuthProfileStore(agentDir);
    expect(store.accountPlace).toEqual({ [KEY]: "not_routable" });
    expect(store.accountKindPlaces?.[KEY]?.places).toMatchObject({
      "spoken-replies": "routable",
      "image-generation": "not_routable",
    });
    expect(isPlaceStepOpen(store, KEY)).toBe(false);
    // Reconnecting is not an add, and an operator's move stands against later adds.
    expect(await setAccountPlace({ profileId: KEY, kind: "spoken-replies", place: "not_routable", agentDir })).toBe(
      true,
    );
    await addKey({ profileId: KEY2 });
    await addKey();
    expect(readAccountPlace(ensureAuthProfileStore(agentDir), KEY, "spoken-replies")).toBe("not_routable");
  });

  it("holds the uses that can bill off when the add asks for it, and the step confirms them", async () => {
    await addKey({ hold: true });
    let store = ensureAuthProfileStore(agentDir);
    expect(isPlaceStepOpen(store, KEY)).toBe(true);
    // The default proposed speech on; the hold stores it off, so nothing that bills is used before Done.
    expect(readAccountPlace(store, KEY, "spoken-replies")).toBe("not_routable");
    const used = accountUsedFor({ store, profileId: KEY }) ?? [];
    const speech = used.find((row) => row.kind === "spoken-replies");
    expect(speech).toMatchObject({
      phrase: "pay_per_use",
      canBill: true,
      proposed: "routable",
      held: true,
      routable: false,
    });
    expect(used.find((row) => row.kind === "chat")).toMatchObject({ proposed: "not_routable", routable: false });
    expect(used.find((row) => row.kind === "chat")?.held).toBeUndefined();

    // Closing the step early (nothing confirmed) leaves everything that bills off.
    expect(await confirmAccountPlaces({ profileId: KEY, places: {}, via: "add", agentDir })).toMatchObject({
      found: true,
      closed: true,
    });
    store = ensureAuthProfileStore(agentDir);
    expect(isPlaceStepOpen(store, KEY)).toBe(false);
    expect(readAccountPlace(store, KEY, "spoken-replies")).toBe("not_routable");
  });

  it("leaves the models allowed one by one when the step of an account just added is answered with Chat off", async () => {
    await addKey({ hold: true });
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    await confirmAccountPlaces({ profileId: KEY, places: { chat: "not_routable" }, via: "add", agentDir });
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
  });

  it("confirms the switches the person set, and only those", async () => {
    await addKey({ hold: true });
    const result = await confirmAccountPlaces({
      profileId: KEY,
      places: { "spoken-replies": "routable", transcription: "routable" },
      via: "add",
      agentDir,
    });
    expect(result.places).toMatchObject({
      "spoken-replies": "routable",
      transcription: "routable",
      embedding: "not_routable",
    });
    const store = ensureAuthProfileStore(agentDir);
    expect(readAccountPlace(store, KEY, "judgement")).toBe("not_routable");
    expect(await confirmAccountPlaces({ profileId: "missing:one", places: {}, via: "add", agentDir })).toMatchObject({
      found: false,
    });
  });

  it("closes the open step when the operator switches a use on from the page, and keeps the other held uses off", async () => {
    await addKey({ hold: true });
    const kind = "spoken-replies" as const;
    const stepOpen = () => isPlaceStepOpen(ensureAuthProfileStore(agentDir), KEY);

    // A use switched off, one placed with no yes of the operator's, and one placed through a grant leave it open.
    await placeAccountForKind({ profileId: KEY, kind, place: "not_routable", agentDir });
    expect(stepOpen()).toBe(true);
    await placeAccountForKind({ profileId: KEY, kind, place: "routable", agentDir });
    expect(stepOpen()).toBe(true);
    await placeAccountForKind({ profileId: KEY, kind, place: "routable", yes: { via: "grant" }, agentDir });
    expect(stepOpen()).toBe(true);

    await placeAccountForKind({ profileId: KEY, kind, place: "routable", yes: { via: "page" }, agentDir });
    expect(stepOpen()).toBe(false);
    const store = ensureAuthProfileStore(agentDir);
    expect(readAccountPlace(store, KEY, kind)).toBe("routable");
    expect(readAccountPlace(store, KEY, "transcription")).toBe("not_routable");
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
  });

  it("switches off the models allowed one by one when the provider's last account goes off for the kind", async () => {
    await addKey();
    await addKey({ profileId: KEY2 });
    await setAccountPlace({ profileId: KEY, kind: "spoken-replies", place: "routable", agentDir });
    await setAccountPlace({ profileId: KEY2, kind: "spoken-replies", place: "routable", agentDir });
    setModelSwitch("spoken-replies", "openai", "always");
    setModelSwitch("chat", "openai/gpt-6-mini", "always");

    // One account off, one still on: the models stay.
    expect(
      await placeAccountForKind({ profileId: KEY, kind: "spoken-replies", place: "not_routable", agentDir }),
    ).toEqual({
      found: true,
      clearedAllowed: [],
    });
    // The last one off: the models allowed for that kind go with it, and no other kind's.
    expect(
      await placeAccountForKind({ profileId: KEY2, kind: "spoken-replies", place: "not_routable", agentDir }),
    ).toEqual({
      found: true,
      clearedAllowed: ["openai"],
    });
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
    expect(readAllowedModelKeys("spoken-replies").size).toBe(0);
  });

  it("takes a place back to the default for one kind and leaves the others", async () => {
    await addKey();
    expect(await clearAccountPlace({ profileId: KEY, kind: "image-generation", agentDir })).toBe(true);
    const store = ensureAuthProfileStore(agentDir);
    // The default for a key's use with no place, beside the places it keeps, is held while it bills (item 5).
    expect(readAccountPlace(store, KEY, "image-generation")).toBe("not_routable");
    expect(store.accountKindPlaces?.[KEY]?.places?.["image-generation"]).toBeUndefined();
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
    expect(await clearAccountPlace({ profileId: KEY, kind: "image-generation", agentDir })).toBe(false);
  });
});
