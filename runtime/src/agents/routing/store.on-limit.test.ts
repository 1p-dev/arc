import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRoutingSchema } from "../../config/zod-schema.model-routing.js";
import { closeRoutingStore, readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// A harness rule's limit option (`onLimit`) is kept with the rule: written, read back, validated at the write
// boundary, and added to a store made before it.

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

const rule = (onLimit?: "fallover" | "wait") => ({
  id: "harness-claude",
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5"] },
  ...(onLimit ? { onLimit } : {}),
});

function tmpDb(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "routing-on-limit-")), "routing.db");
}

describe("a harness rule's limit option", () => {
  it("is kept with the rule, and absent when the rule has none", () => {
    setRoutingDbPathForTests(tmpDb());
    writeRoutingTable({ rules: [rule("wait"), { ...rule(), id: "harness-codex" }] });
    closeRoutingStore();
    const rules = readRoutingTable().rules ?? [];
    expect(rules.find((r) => r.id === "harness-claude")?.onLimit).toBe("wait");
    expect(rules.find((r) => r.id === "harness-codex")?.onLimit).toBeUndefined();
  });

  it("is validated at the write boundary: fallover or wait, nothing else", () => {
    expect(ModelRoutingSchema.safeParse({ rules: [rule("wait")] }).success).toBe(true);
    expect(ModelRoutingSchema.safeParse({ rules: [rule("fallover")] }).success).toBe(true);
    expect(ModelRoutingSchema.safeParse({ rules: [{ ...rule(), onLimit: "retry" }] }).success).toBe(false);
  });

  it("is added to a routing store made before it, which keeps its rules", () => {
    const file = tmpDb();
    const old = new DatabaseSync(file);
    old.exec(
      `CREATE TABLE routing_rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, when_json TEXT NOT NULL, role TEXT, use_json TEXT NOT NULL)`,
    );
    old
      .prepare(
        `INSERT INTO routing_rules (id, position, enabled, when_json, role, use_json) VALUES (?, 0, 1, ?, NULL, ?)`,
      )
      .run("harness-claude", JSON.stringify(rule().when), JSON.stringify(rule().use));
    old.close();
    setRoutingDbPathForTests(file);
    expect(readRoutingTable().rules?.map((r) => [r.id, r.onLimit])).toEqual([["harness-claude", undefined]]);
    writeRoutingTable({ rules: [rule("wait")] });
    closeRoutingStore();
    expect(readRoutingTable().rules?.[0]?.onLimit).toBe("wait");
  });
});
