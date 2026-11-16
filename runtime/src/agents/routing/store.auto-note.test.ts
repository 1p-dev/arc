import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRoutingSchema } from "../../config/zod-schema.model-routing.js";
import { closeRoutingStore, readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

afterEach(() => {
  setRoutingDbPathForTests(null);
});

describe("the operator's note for Auto", () => {
  it("is kept with the routing table, and removed when the table no longer carries it", () => {
    setRoutingDbPathForTests(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "routing-auto-note-")), "routing.db"));
    writeRoutingTable({ default: { auto: true }, autoNote: "Prefer Claude" });
    closeRoutingStore();
    expect(readRoutingTable().autoNote).toBe("Prefer Claude");
    writeRoutingTable({ default: { auto: true } });
    expect(readRoutingTable().autoNote).toBeUndefined();
  });

  it("is refused at the write boundary past 500 characters", () => {
    expect(ModelRoutingSchema.safeParse({ autoNote: "Prefer Claude" }).success).toBe(true);
    expect(ModelRoutingSchema.safeParse({ autoNote: "x".repeat(501) }).success).toBe(false);
  });
});
