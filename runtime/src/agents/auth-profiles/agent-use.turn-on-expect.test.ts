import { describe, expect, it } from "vitest";
import { setAccountAgentUse } from "./agent-use.js";
import type { AuthProfileStore } from "./types.js";

// "Let my agents use it" turned on by a yes that came after the ask: written only if the switch is still as the card
// showed it, checked inside the locked update (T-1207, `plans/turn-on-cards-dont-block/02-shape.md`).

const ASKED_AT = "2026-12-07T15:00:00.000Z";
const LATER = Date.parse("2026-12-07T15:20:00.000Z");

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "google-antigravity:node-1": {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      },
    },
  };
}

const fakeUpdate = (held: AuthProfileStore) =>
  (async ({ updater }: { updater: (s: AuthProfileStore) => boolean | Promise<boolean> }) =>
    (await updater(held)) ? held : null) as unknown as NonNullable<Parameters<typeof setAccountAgentUse>[1]>["update"];

const YES = { profileId: "google-antigravity:node-1", allowed: true, by: "s: approved", now: LATER };

describe("turning agent use on as the card asked it", () => {
  it("writes when the switch is still off as the card showed it", async () => {
    const held = store();
    const written = await setAccountAgentUse(
      { ...YES, asAsked: { allowed: false, row: null } },
      { update: fakeUpdate(held) },
    );
    expect(written).toMatchObject({ ok: true });
    expect(held.agentUse?.["google-antigravity:node-1"]?.allowed).toBe(true);
  });

  it("writes when a saved off row is unchanged since the ask", async () => {
    const row = { allowed: false, by: "operator", at: "2026-12-01T09:00:00.000Z" };
    const held = store();
    held.agentUse = { "google-antigravity:node-1": { ...row } };
    const written = await setAccountAgentUse(
      { ...YES, asAsked: { allowed: false, row } },
      { update: fakeUpdate(held) },
    );
    expect(written).toMatchObject({ ok: true });
    expect(held.agentUse["google-antigravity:node-1"]?.allowed).toBe(true);
  });

  it("writes nothing when the account went away", async () => {
    const held: AuthProfileStore = { version: 1, profiles: {} };
    const written = await setAccountAgentUse(
      { ...YES, asAsked: { allowed: false, row: null } },
      { update: fakeUpdate(held) },
    );
    expect(written).toEqual({ ok: false, error: "unknown_account" });
  });

  it("writes nothing when it was turned on meanwhile", async () => {
    const held = store();
    held.agentUse = { "google-antigravity:node-1": { allowed: true, by: "operator", at: ASKED_AT } };
    const written = await setAccountAgentUse(
      { ...YES, asAsked: { allowed: false, row: null } },
      { update: fakeUpdate(held) },
    );
    expect(written).toEqual({ ok: false, error: "changed", what: "already_on" });
  });

  it("writes nothing when somebody set it again since the ask", async () => {
    const held = store();
    held.agentUse = { "google-antigravity:node-1": { allowed: false, by: "operator", at: ASKED_AT } };
    const written = await setAccountAgentUse(
      { ...YES, asAsked: { allowed: false, row: null } },
      { update: fakeUpdate(held) },
    );
    expect(written).toEqual({ ok: false, error: "changed", what: "switch" });
    expect(held.agentUse["google-antigravity:node-1"]?.by).toBe("operator");
  });
});
