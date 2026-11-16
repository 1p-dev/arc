import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveKindOrder } from "./kind-resolver.js";
import {
  clearAllowedModelsOfProvider,
  closeRoutingStore,
  readAllowedModelKeys,
  readKindLists,
  readKindOrder,
  readModelSwitches,
  readNotRoutableModelKeys,
  readTurnedOffModelsOfProvider,
  resetKindLists,
  routingStoreRevision,
  setModelNotRoutable,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindLists,
  writeKindOrder,
} from "./store.js";

describe("a model's switch and a kind's order, stored apart (routing experience)", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("writes an order and no switch: a drag never marks a row as placed", async () => {
    await writeKindOrder("judgement", ["b/2", "a/1", "c/3"]);
    expect(readKindOrder("judgement")).toEqual(["b/2", "a/1", "c/3"]);
    expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: [], off: [] });
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1", "c/3"], notRoutable: [] });
  });

  it("writes a switch and leaves the order alone", async () => {
    await writeKindOrder("judgement", ["a/1"]);
    expect(setModelSwitch("judgement", "b/2", "always")).toBe(true);
    expect(setModelSwitch("judgement", "c/3", "never")).toBe(true);
    expect(readKindOrder("judgement")).toEqual(["a/1"]);
    expect(readKindLists("judgement")).toEqual({ routable: ["a/1"], notRoutable: ["c/3"], allowed: ["b/2"] });
  });

  it("keeps one switch for a model and kind, replaces it, and takes it away", () => {
    expect(setModelSwitch("chat", "openai/gpt-6", "never")).toBe(true);
    const revision = routingStoreRevision();
    expect(setModelSwitch("chat", "openai/gpt-6", "never")).toBe(false);
    expect(routingStoreRevision()).toBe(revision);
    expect(setModelSwitch("chat", "openai/gpt-6", "always")).toBe(true);
    expect(readModelSwitches("chat")).toEqual({ allowed: ["openai/gpt-6"], blocked: [], off: [] });
    expect(setModelSwitch("chat", "openai/gpt-6", null)).toBe(true);
    expect(setModelSwitch("chat", "openai/gpt-6", null)).toBe(false);
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: [], off: [] });
  });

  it("keeps a switch for one kind from reaching another kind's model of the same key", () => {
    setModelSwitch("chat", "google/gemini-3", "never");
    expect(readModelSwitches("image-description").blocked).toEqual([]);
    setModelSwitch("image-description", "google/gemini-3", "always");
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: ["google/gemini-3"], off: [] });
  });

  it("answers the old chat reads from chat's switches: blocked models and allowed ones", () => {
    setModelNotRoutable("openai/gpt-6", true);
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    expect([...readNotRoutableModelKeys()]).toEqual(["openai/gpt-6"]);
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
    // Taking a block away leaves an allow alone, and a block alone is what it removes.
    expect(setModelNotRoutable("openai/gpt-6-mini", false)).toBe(false);
    expect(setModelNotRoutable("openai/gpt-6", false)).toBe(true);
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
  });

  it("clears the models allowed from a provider, and only that provider's and that kind's", () => {
    setModelSwitch("spoken-replies", "openai", "always");
    setModelSwitch("chat", "openai/gpt-6", "always");
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    setModelSwitch("chat", "openai-codex/gpt-6", "always");
    setModelSwitch("chat", "anthropic/opus", "never");
    expect(clearAllowedModelsOfProvider("chat", "OpenAI").toSorted()).toEqual(["openai/gpt-6", "openai/gpt-6-mini"]);
    expect(readModelSwitches("chat")).toEqual({
      allowed: ["openai-codex/gpt-6"],
      blocked: ["anthropic/opus"],
      off: [],
    });
    // A kind whose rows are providers keys them by the provider id.
    expect(clearAllowedModelsOfProvider("spoken-replies", "openai")).toEqual(["openai"]);
    expect(clearAllowedModelsOfProvider("spoken-replies", "openai")).toEqual([]);
  });

  it("keeps the older two-list write: the order and the blocks, and the allowed models untouched", async () => {
    setModelSwitch("judgement", "x/allowed", "always");
    await writeKindLists("judgement", { routable: ["b/2", "b/2"], notRoutable: ["c/3", "b/2"] });
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2"], notRoutable: ["c/3"], allowed: ["x/allowed"] });
    await writeKindLists("judgement", { routable: ["a/1"], notRoutable: [] });
    expect(readKindLists("judgement").notRoutable).toEqual([]);
  });

  it("resets a kind to its default order and clears its switches, and no other kind's", async () => {
    await writeKindOrder("judgement", ["a/1"]);
    setModelSwitch("judgement", "a/1", "always");
    setModelSwitch("web-search", "brave", "never");
    await resetKindLists("judgement");
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
    expect(readModelSwitches("web-search").blocked).toEqual(["brave"]);
  });

  // Frank, 2026-11-15: a model turned off for one kind ("off"), the third switch.
  describe("a model turned off for a kind", () => {
    it("is stored as its third switch, read beside the others and only for that kind", () => {
      expect(setModelSwitch("image-generation", "openai/dall-e-3", "off")).toBe(true);
      expect(setModelSwitch("image-generation", "openai/dall-e-3", "off")).toBe(false);
      expect(readModelSwitches("image-generation")).toEqual({ allowed: [], blocked: [], off: ["openai/dall-e-3"] });
      expect(readKindLists("image-generation")).toEqual({ routable: [], notRoutable: [], off: ["openai/dall-e-3"] });
      // Its other kinds are untouched.
      expect(readModelSwitches("image-description").off).toEqual([]);
      expect(readKindLists("image-description")).toEqual({ routable: [], notRoutable: [] });
    });

    it("replaces the model's other switch, since a model has one switch for a kind", () => {
      setModelSwitch("judgement", "a/1", "always");
      setModelSwitch("judgement", "a/1", "off");
      expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: [], off: ["a/1"] });
      setModelSwitch("judgement", "a/1", "never");
      expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: ["a/1"], off: [] });
    });

    it("is never lifted by the older two-list write, which writes the order and the blocks", async () => {
      setModelSwitch("spoken-replies", "elevenlabs", "off");
      await writeKindLists("spoken-replies", {
        routable: ["elevenlabs", "openai"],
        notRoutable: ["elevenlabs", "microsoft"],
      });
      await writeKindLists("spoken-replies", { routable: ["openai"], notRoutable: ["elevenlabs"] });
      // The second write named it as blocked: the block does not replace the off, and the first write's block is gone.
      expect(readModelSwitches("spoken-replies")).toEqual({ allowed: [], blocked: [], off: ["elevenlabs"] });
      expect(readKindOrder("spoken-replies")).toEqual(["openai"]);
    });

    it("is cleared by a reset, with the kind's other switches", async () => {
      setModelSwitch("embedding", "gemini/gemini-embedding-2", "off");
      setModelSwitch("judgement", "a/1", "off");
      await resetKindLists("embedding");
      expect(readModelSwitches("embedding").off).toEqual([]);
      expect(readModelSwitches("judgement").off).toEqual(["a/1"]);
    });

    it("needs no upgrade: a store from before reads as it did, and a value a build does not know is no switch", () => {
      // A store written before "off" holds only "always" and "never", in the same table: read as before.
      setModelSwitch("judgement", "a/1", "always");
      setModelSwitch("judgement", "b/2", "never");
      expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: ["b/2"], allowed: ["a/1"] });
      // The previous image reads "off" as this build reads a value it does not know: no switch, so after a rollback a
      // model turned off follows its account again, and nothing fails to load.
      setModelSwitch("judgement", "c/3", "someday" as never);
      expect(readModelSwitches("judgement")).toEqual({ allowed: ["a/1"], blocked: ["b/2"], off: [] });
    });

    // Roll 60 on mai, 2026-11-15: Turn back on wrote "never", so a row with no switch came back blocked and stopped
    // following its account. The switch it had is kept beside the off, and Turn back on puts back exactly that.
    it("keeps the switch it had beside the off, until any other switch replaces the off", () => {
      setModelSwitch("judgement", "a/1", "always");
      setModelSwitch("judgement", "b/2", "never");
      for (const key of ["a/1", "b/2", "c/3"]) {
        setModelSwitch("judgement", key, "off");
      }
      expect(readKindLists("judgement")).toEqual({
        routable: [],
        notRoutable: [],
        off: ["a/1", "b/2", "c/3"],
        offFrom: { "a/1": "always", "b/2": "never" },
      });
      // Back on, with the switch it had or none, and the kept switch goes with the off.
      setModelSwitch("judgement", "a/1", "always");
      setModelSwitch("judgement", "b/2", null);
      setModelSwitch("judgement", "c/3", null);
      expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [], allowed: ["a/1"] });
      setModelSwitch("judgement", "b/2", "off");
      expect(readKindLists("judgement").offFrom).toBeUndefined();
    });

    it("keeps its place in the order while it is off, so turned back on it is where it was", async () => {
      await writeKindOrder("judgement", ["a/1", "b/2", "c/3"]);
      const rows = ["a/1", "b/2", "c/3"].map((key) => ({ key, provider: key.split("/")[0] }));
      const upper = (): string[] => {
        const stored = readKindLists("judgement");
        const order = resolveKindOrder({ kind: "judgement", rows, stored, facts: { providerOrder: [] } });
        return order.routable.map((state) => state.row.key);
      };
      setModelSwitch("judgement", "b/2", "off");
      expect(upper()).toEqual(["a/1", "c/3"]);
      expect(readKindOrder("judgement")).toEqual(["a/1", "b/2", "c/3"]);
      setModelSwitch("judgement", "b/2", null);
      expect(upper()).toEqual(["a/1", "b/2", "c/3"]);
    });

    it("names a provider's models turned off for a kind, by their row keys", () => {
      setModelSwitch("image-generation", "openai/dall-e-3", "off");
      setModelSwitch("image-generation", "openai-codex/gpt-image-2", "off");
      setModelSwitch("live-voice", "openai", "off");
      expect(readTurnedOffModelsOfProvider("image-generation", "OpenAI")).toEqual(["openai/dall-e-3"]);
      expect(readTurnedOffModelsOfProvider("live-voice", "openai")).toEqual(["openai"]);
      expect(readTurnedOffModelsOfProvider("judgement", "openai")).toEqual([]);
    });
  });
});

// A store a build before the kept switch wrote: its table has no off_from, and an off there kept nothing. It opens,
// gains the column, and its off reads as having had no switch, so Turn back on leaves the model following its account.
describe("a routing store from before the switch was kept beside an off", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-off-from-"));
    const file = path.join(dir, "routing.db");
    const db = new (requireNodeSqlite().DatabaseSync)(file);
    db.exec(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO routing_settings (key, value_json) VALUES ('schema_version', '2');
      CREATE TABLE routing_model_switches (
        kind TEXT NOT NULL, row_key TEXT NOT NULL, model_switch TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (kind, row_key)
      );
      INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES ('judgement', 'a/1', 'off', 1);
    `);
    db.close();
    setRoutingDbPathForTests(file);
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads an old off as having had no switch, and keeps the next one's", () => {
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [], off: ["a/1"] });
    setModelSwitch("judgement", "b/2", "always");
    setModelSwitch("judgement", "b/2", "off");
    expect(readKindLists("judgement").offFrom).toEqual({ "b/2": "always" });
  });

  it("never lets a switch kept from one off stand for a later off the previous image wrote", () => {
    setModelSwitch("judgement", "b/2", "always");
    setModelSwitch("judgement", "b/2", "off");
    closeRoutingStore();
    // The previous image, after a rollback: its upsert sets the switch and knows no off_from.
    const db = new (requireNodeSqlite().DatabaseSync)(path.join(dir, "routing.db"));
    const write = db.prepare(
      `INSERT INTO routing_model_switches (kind, row_key, model_switch, created_at) VALUES ('judgement', 'b/2', ?, 2)
       ON CONFLICT(kind, row_key) DO UPDATE SET model_switch = excluded.model_switch, created_at = excluded.created_at`,
    );
    write.run("never");
    write.run("off");
    db.close();
    // Turned off from a block: the allow kept from the first off is gone, so Turn back on cannot make it automatic.
    expect(readKindLists("judgement").offFrom).toBeUndefined();
  });
});
