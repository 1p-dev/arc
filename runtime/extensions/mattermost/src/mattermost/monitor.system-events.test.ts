import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Until 2026-10-02 every inbound post queued a system event ("Mattermost DM
// from <name>: <first 160 characters>"), which the next turn prefixed to the
// same message as the sender's words, so the model read it twice and the web
// chat drew it as a system card. The post handler has no in-process harness,
// so this pins the source: the only system event the monitor queues is a
// reaction's.
describe("mattermost monitor system events", () => {
  it("queues none for an inbound post; reactions are the only system event", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "monitor.ts"), "utf8");
    const calls = [...source.matchAll(/enqueueSystemEvent\(([\s\S]*?)\);/g)].map((match) => match[1] ?? "");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("contextKey: `mattermost:reaction:");
  });
});
