import { describe, expect, it } from "vitest";

import { AgentEntrySchema } from "../../easyclaw/src/config/zod-schema.agent-runtime.js";
import { ALLOWED_AGENT_KEYS } from "../../easyclaw/src/agents/registry/provision.js";

/**
 * `ALLOWED_AGENT_KEYS` is a hand-kept mirror of `AgentEntrySchema`, and since
 * 2026-08-29 it is load-bearing in both directions.
 *
 * The boot sweep deletes every key outside that set from the config it is about
 * to write. Before 2026-08-29 it deleted them from a snapshot that was thrown
 * away, so drift cost nothing and nobody would have noticed: a key MISSING from
 * the list was invisible, and a key missing from the SCHEMA merely meant the
 * write failed. Now the strip runs on the fresh config inside the write lock,
 * which is the copy the schema validates and the writer persists, so:
 *
 *  - a key in the schema but not in this list is an operator's valid block that
 *    the sweep silently DELETES on the next boot. `sentry` was in exactly that
 *    state when the strip went live, which is what this file was written for.
 *  - a key in this list but not in the schema is a key the strip lets through
 *    and `.strict()` then refuses, so the whole sweep's write fails -- the
 *    defect the strip exists to prevent.
 *
 * Neither direction is visible in any other test: one is a silent deletion, the
 * other a warning line in a journal.
 */
describe("the boot sweep's allowed-key mirror", () => {
  const schemaKeys = Object.keys(AgentEntrySchema.shape).sort();
  const allowed = [...ALLOWED_AGENT_KEYS].sort();

  it("matches AgentEntrySchema exactly, in both directions", () => {
    expect(allowed).toEqual(schemaKeys);
  });

  it("names no key the schema does not have", () => {
    // Called out separately from the equality above so a failure says WHICH
    // direction drifted, and which key.
    expect(allowed.filter((key) => !schemaKeys.includes(key))).toEqual([]);
  });

  it("is missing no key the schema has", () => {
    expect(schemaKeys.filter((key) => !ALLOWED_AGENT_KEYS.has(key))).toEqual([]);
  });

  it("CONTROL: the comparison can actually fail", () => {
    // Without this the three cases above would pass just as happily against an
    // empty schema shape or an unreadable import.
    expect(schemaKeys.length).toBeGreaterThan(15);
    expect(schemaKeys).toContain("id");
    expect([...ALLOWED_AGENT_KEYS, "definitely-not-a-key"].sort()).not.toEqual(schemaKeys);
  });
});
