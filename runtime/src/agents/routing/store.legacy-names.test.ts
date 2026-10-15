import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_PROVIDER_IDS } from "../../canon/legacy-names.js";
import {
  closeRoutingStore,
  getSessionRoute,
  readRoutingTable,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";

const NEW_PROVIDER = "player-one-dev-fake";
const OLD_PROVIDER = Object.entries(LEGACY_PROVIDER_IDS).find(([, next]) => next === NEW_PROVIDER)?.[0] ?? "";

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-legacy-names-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
}

afterEach(() => {
  setRoutingDbPathForTests(null);
});

describe("a routing store an older build wrote", () => {
  it("reads a renamed provider under its new id in rules, lists, settings and chat routes", async () => {
    expect(OLD_PROVIDER).not.toBe("");
    freshStore();
    writeRoutingTable({
      lists: { fake: { models: [`${OLD_PROVIDER}/echo-32k[high]`, "anthropic/claude-opus-5"] } },
      rules: [{ id: "r1", when: [{ channel: "dev" } as never], use: { models: [`${OLD_PROVIDER}/echo-32k`] } }],
      default: { role: "chat", provider: OLD_PROVIDER },
      providerOrder: [OLD_PROVIDER, "anthropic"],
    });
    await setSessionRoute("agent:main:main", { models: [`${OLD_PROVIDER}/echo-32k`] });
    closeRoutingStore();

    const table = readRoutingTable();
    expect(table.lists?.fake?.models).toEqual([`${NEW_PROVIDER}/echo-32k[high]`, "anthropic/claude-opus-5"]);
    expect(table.rules?.[0]?.use).toEqual({ models: [`${NEW_PROVIDER}/echo-32k`] });
    expect(table.default).toEqual({ role: "chat", provider: NEW_PROVIDER });
    expect(table.providerOrder).toEqual([NEW_PROVIDER, "anthropic"]);
    expect(getSessionRoute("agent:main:main")).toEqual({ models: [`${NEW_PROVIDER}/echo-32k`] });
  });

  it("leaves every other string as it was", () => {
    freshStore();
    writeRoutingTable({ lists: { [OLD_PROVIDER]: { label: OLD_PROVIDER, models: ["anthropic/claude-opus-5"] } } });
    closeRoutingStore();
    // List ids are row keys, not JSON values, so an id that happens to spell an
    // old provider is the operator's own name; a label is matched exactly too.
    const table = readRoutingTable();
    expect(Object.keys(table.lists ?? {})).toEqual([OLD_PROVIDER]);
    expect(table.lists?.[OLD_PROVIDER]?.models).toEqual(["anthropic/claude-opus-5"]);
  });
});
