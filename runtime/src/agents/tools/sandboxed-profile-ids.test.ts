/**
 * Stand-in account ids for sandboxed callers: which ids are stood in, how ids are found inside text, and how a
 * sandboxed caller's ids are mapped back or refused.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

const configMock = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }));
const storeMock = vi.hoisted(() => ({ fails: false }));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ auth: configMock.auth }),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => {
    if (storeMock.fails) {
      throw new Error("the account store can't be read");
    }
    return { version: 1, profiles: {} };
  },
}));

const {
  buildSandboxedProfileIds,
  knownProfileIdsOfStore,
  profileIdMayIdentifyPerson,
  readKnownProfileIds,
  runWithSandboxedProfileIds,
  translateSandboxedProfileIdParams,
  withStandInsInErrors,
} = await import("./sandboxed-profile-ids.js");

const KEY = Buffer.alloc(32, 7);
const UUID_ID = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";
const EMAIL_ID = "openai-codex:alex-example.com";
const MACHINE_ID = "google-antigravity:studio-pc";

const IDS = {
  current: ["anthropic:default", UUID_ID, EMAIL_ID, "anthropic:via:cliproxy:a1", "xai:api-key", MACHINE_ID],
  mentioned: ["anthropic:default", UUID_ID, EMAIL_ID, "anthropic:via:cliproxy:a1", "xai:api-key", MACHINE_ID],
};

describe("profileIdMayIdentifyPerson", () => {
  it("shows the tails Arc gives itself and stands in every other", () => {
    for (const id of [
      "anthropic:default",
      "openai:account-2",
      "openai-codex:acct-0a1b2c3d",
      "xai:api-key",
      "player-one-provider:platform",
      "cliproxy:a1",
      "anthropic:via:cliproxy:a12",
    ]) {
      expect(profileIdMayIdentifyPerson(id), id).toBe(false);
    }
    for (const id of [
      UUID_ID,
      EMAIL_ID,
      MACHINE_ID,
      "google-antigravity:node-1~alex",
      "anthropic:work",
      "anthropic:default-2",
      "openai-codex:acct-0a1b2c3d4e",
      "anthropic:via:cliproxy:alex@example.test", // pii-ok: fake address in a router name not given by Arc
      "anthropic:via:cliproxy",
    ]) {
      expect(profileIdMayIdentifyPerson(id), id).toBe(true);
    }
    expect(profileIdMayIdentifyPerson("anthropic")).toBe(false);
  });
});

describe("buildSandboxedProfileIds", () => {
  const ids = buildSandboxedProfileIds([IDS], KEY);
  const hex = (id: string) => createHmac("sha256", KEY).update(id).digest("hex").slice(0, 10);

  it("stands in an id as <provider>:acct-<10 hex> of its HMAC under the key, and keeps the rest", () => {
    expect(ids.standInOf(EMAIL_ID)).toBe(`openai-codex:acct-${hex(EMAIL_ID)}`);
    expect(ids.standInOf(UUID_ID)).toMatch(/^anthropic:acct-[0-9a-f]{10}$/u);
    expect(ids.standInOf(MACHINE_ID)).toMatch(/^google-antigravity:acct-[0-9a-f]{10}$/u);
    expect(ids.standInOf("anthropic:default")).toBeUndefined();
    expect(ids.standInOf("anthropic:via:cliproxy:a1")).toBeUndefined();
    expect(ids.standInOf("xai:api-key")).toBeUndefined();
    // Another key, other stand-ins.
    expect(buildSandboxedProfileIds([IDS], Buffer.alloc(32, 8)).standInOf(EMAIL_ID)).not.toBe(ids.standInOf(EMAIL_ID));
  });

  it("rewrites whole values, keys and ids inside text, giving back a sentence's period", () => {
    const standIn = ids.standInOf(EMAIL_ID) as string;
    const uuidStandIn = ids.standInOf(UUID_ID) as string;
    const out = ids.rewrite({
      id: EMAIL_ID,
      order: { anthropic: ["anthropic:default", UUID_ID] },
      [UUID_ID]: { note: `No account "${EMAIL_ID}". Valid ids: ${UUID_ID}, anthropic:default.` },
      inside: `x${EMAIL_ID} https://openai-codex:alex@example.test 10:30 2026-12-21T10:30:00Z`, // pii-ok secret-scan-ok: fake address and userinfo the rewrite must leave alone
      count: 3,
      flag: true,
      none: null,
    });
    expect(out).toEqual({
      id: standIn,
      order: { anthropic: ["anthropic:default", uuidStandIn] },
      [uuidStandIn]: { note: `No account "${standIn}". Valid ids: ${uuidStandIn}, anthropic:default.` },
      inside: `x${EMAIL_ID} https://openai-codex:alex@example.test 10:30 2026-12-21T10:30:00Z`, // pii-ok secret-scan-ok: fake address and userinfo the rewrite must leave alone
      count: 3,
      flag: true,
      none: null,
    });
    // A model pin names its account after "@": that id is stood in too.
    expect(ids.rewrite(`anthropic/claude-opus-5@${UUID_ID}, openai-codex/gpt-5@${EMAIL_ID}.`)).toBe(
      `anthropic/claude-opus-5@${uuidStandIn}, openai-codex/gpt-5@${standIn}.`,
    );
    // A longer token is its own id, never a partial hit on a shorter one.
    expect(ids.rewrite(`${EMAIL_ID}.au`)).toBe(`openai-codex:acct-${hex(`${EMAIL_ID}.au`)}`);
    expect(ids.rewrite(`${EMAIL_ID}x`)).toBe(`openai-codex:acct-${hex(`${EMAIL_ID}x`)}`);
    // A stand-in, an unknown provider and a tail that names nobody are left alone.
    expect(ids.rewrite(`${standIn} nobody:alex-example.com anthropic:default`)).toBe(
      `${standIn} nobody:alex-example.com anthropic:default`,
    );
  });

  it("rewrites an id made from an address whole, whatever characters the address holds", () => {
    for (const id of [
      "openai-codex:pat.o'neil@example.test", // pii-ok: fake address
      "openai-codex:pat&sam/home=1@example.test", // pii-ok: fake address
      "openai-codex:jos\u00e9@ex\u00e4mple.test", // pii-ok: fake address
    ]) {
      const standIn = `openai-codex:acct-${hex(id)}`;
      expect(ids.rewrite(`"${id}" is cooling: ${id}, ${id}.`)).toBe(`"${standIn}" is cooling: ${standIn}, ${standIn}.`);
      expect(ids.rewrite(`openai-codex/gpt-5@${id}`)).toBe(`openai-codex/gpt-5@${standIn}`);
      expect(ids.rewrite({ [`auth.profiles.${id}`]: id })).toEqual({ [`auth.profiles.${standIn}`]: standIn });
    }
    // Two ids in one list stay two, and a possessive is not part of the id.
    expect(ids.rewrite(`anthropic:default, ${EMAIL_ID}'s`)).toBe(
      `anthropic:default, openai-codex:acct-${hex(EMAIL_ID)}'s`,
    );
  });

  it("rewrites a guessed id the same way whether or not the account exists", () => {
    const bob = "openai-codex:bob-example.com";
    const text = ids.rewrite(`models: ${EMAIL_ID}, ${bob}.`);
    expect(text).toBe(`models: openai-codex:acct-${hex(EMAIL_ID)}, openai-codex:acct-${hex(bob)}.`);
    // The providers Arc ships count even with no account of them.
    const empty = buildSandboxedProfileIds([{ current: [], mentioned: [] }], KEY, ["openai-codex"]);
    expect(empty.rewrite(bob)).toBe(`openai-codex:acct-${hex(bob)}`);
  });

  it("maps a stand-in back only to an account in the store now", () => {
    const gone = buildSandboxedProfileIds([{ current: [], mentioned: [EMAIL_ID] }], KEY);
    const standIn = gone.standInOf(EMAIL_ID) as string;
    expect(standIn).toBe(ids.standInOf(EMAIL_ID));
    expect(gone.realOf(standIn)).toBeUndefined();
    expect(ids.realOf(standIn)).toBe(EMAIL_ID);
    expect(ids.realOf(standIn.toUpperCase())).toBe(EMAIL_ID);
    expect(ids.realOf("openai-codex:acct-0000000000")).toBeUndefined();
  });
});

describe("knownProfileIdsOfStore", () => {
  it("reads the store's accounts and every id its records still name", () => {
    const known = knownProfileIdsOfStore({
      version: 1,
      profiles: { [EMAIL_ID]: { type: "oauth", provider: "openai-codex" } } as never,
      order: { anthropic: [UUID_ID] },
      lastGood: { google: "google:old@example.test" }, // pii-ok: fake address
      usageStats: { "xai:gone-person": {} },
    });
    expect(known.current).toEqual([EMAIL_ID]);
    expect([...known.mentioned].toSorted()).toEqual(
      [EMAIL_ID, UUID_ID, "google:old@example.test", "xai:gone-person"].toSorted(), // pii-ok: fake address
    );
  });
});

describe("translateSandboxedProfileIdParams", () => {
  const ids = buildSandboxedProfileIds([IDS], KEY);
  const fields = { single: ["profileId"], list: ["order"], providerOrAccount: ["provider"] };

  it("reads an id with the padding a caller may add, so a padded real id is refused and a padded stand-in maps", () => {
    const standIn = ids.standInOf(EMAIL_ID) as string;
    expect(translateSandboxedProfileIdParams({ profileId: ` ${EMAIL_ID}` }, fields, ids)).toEqual({
      ok: false,
      given: EMAIL_ID,
    });
    expect(translateSandboxedProfileIdParams({ profileId: ` ${standIn} ` }, fields, ids)).toEqual({
      ok: true,
      params: { profileId: EMAIL_ID },
    });
  });

  it("maps stand-ins to real ids and passes ids that name nobody", () => {
    const standIn = ids.standInOf(UUID_ID) as string;
    expect(
      translateSandboxedProfileIdParams(
        { profileId: standIn, order: [standIn, "anthropic:default"], provider: "anthropic", other: standIn },
        fields,
        ids,
      ),
    ).toEqual({
      ok: true,
      params: { profileId: UUID_ID, order: [UUID_ID, "anthropic:default"], provider: "anthropic", other: standIn },
    });
    expect(translateSandboxedProfileIdParams({ provider: standIn }, fields, ids)).toEqual({
      ok: true,
      params: { provider: UUID_ID },
    });
  });

  it("refuses anything but a string in an id param", () => {
    for (const params of [
      { profileId: ["anthropic:default"] },
      { profileId: { id: "anthropic:default" } },
      { profileId: 7 },
      { order: [["anthropic:default"]] },
      { order: [{}] },
      { order: "anthropic:default" },
    ]) {
      expect(translateSandboxedProfileIdParams(params, fields, ids).ok, JSON.stringify(params)).toBe(false);
    }
    expect(translateSandboxedProfileIdParams({ profileId: null, order: undefined }, fields, ids).ok).toBe(true);
  });

  it("refuses an unknown stand-in or raw profile id", () => {
    expect(translateSandboxedProfileIdParams({ profileId: "anthropic:acct-0123456789" }, fields, ids)).toEqual({
      ok: false,
      given: "anthropic:acct-0123456789",
    });
    expect(translateSandboxedProfileIdParams({ order: ["anthropic:default", UUID_ID] }, fields, ids)).toEqual({
      ok: false,
      given: UUID_ID,
    });
    expect(translateSandboxedProfileIdParams({ provider: EMAIL_ID }, fields, ids)).toEqual({
      ok: false,
      given: EMAIL_ID,
    });
  });
});

describe("readKnownProfileIds", () => {
  it("counts the providers of ids only the config's auth section names", () => {
    const token = "acme-ai:pat-example.org";
    expect(buildSandboxedProfileIds([readKnownProfileIds()], KEY).rewrite(token)).toBe(token);
    configMock.auth = { profiles: { [token]: { provider: "acme-ai", mode: "oauth" } } };
    try {
      expect(readKnownProfileIds().mentioned).toContain(token);
      expect(buildSandboxedProfileIds([readKnownProfileIds()], KEY).rewrite(token)).toMatch(
        /^acme-ai:acct-[0-9a-f]{10}$/u,
      );
    } finally {
      configMock.auth = {};
    }
  });
});

describe("withStandInsInErrors", () => {
  it("keeps the error and its fields, and shows no id, when the accounts can't be read", async () => {
    const error = Object.assign(new Error(`${EMAIL_ID} and acme-ai:pat-example.org can't run`), { code: "held" });
    storeMock.fails = true;
    try {
      const thrown = await withStandInsInErrors(async () => {
        throw error;
      }).catch((caught: unknown) => caught);
      expect(thrown).toBe(error);
      expect(error.code).toBe("held");
      expect(error.message).toMatch(/^openai-codex:acct-[0-9a-f]{10} and acme-ai:acct-[0-9a-f]{10} can't run$/u);
    } finally {
      storeMock.fails = false;
    }
  });
});

describe("runWithSandboxedProfileIds", () => {
  const deps = { readIds: () => IDS, key: () => KEY };
  const fields = { single: ["profileId"] };
  const refuse = (given: string) => ({ status: "error", error: "not_found", given });

  it("runs with the real id and answers with the stand-in, error messages too", async () => {
    const standIn = buildSandboxedProfileIds([IDS], KEY).standInOf(EMAIL_ID) as string;
    const seen: unknown[] = [];
    const result = await runWithSandboxedProfileIds(
      { profileId: standIn },
      fields,
      async (params) => {
        seen.push(params.profileId);
        return { status: "ok", profileId: params.profileId, note: `Moved ${String(params.profileId)}.` };
      },
      refuse,
      deps,
    );
    expect(seen).toEqual([EMAIL_ID]);
    expect(result).toEqual({ status: "ok", profileId: standIn, note: `Moved ${standIn}.` });
    await expect(
      runWithSandboxedProfileIds(
        { profileId: standIn },
        fields,
        async () => {
          throw new Error(`unknown provider account ${EMAIL_ID}`);
        },
        refuse,
        deps,
      ),
    ).rejects.toThrow(`unknown provider account ${standIn}`);
  });

  it("stands in an account the call itself adds, in that same answer", async () => {
    const added = "openai-codex:new-person-example.com";
    const result = await runWithSandboxedProfileIds(
      {},
      fields,
      async () => ({ status: "ok", profile: added }),
      refuse,
      deps,
    );
    expect(result).toEqual({
      status: "ok",
      profile: `openai-codex:acct-${createHmac("sha256", KEY).update(added).digest("hex").slice(0, 10)}`,
    });
  });

  it("refuses without running", async () => {
    let ran = false;
    const result = await runWithSandboxedProfileIds(
      { profileId: EMAIL_ID },
      fields,
      async () => {
        ran = true;
        return { status: "ok" };
      },
      refuse,
      deps,
    );
    expect(ran).toBe(false);
    expect(result).toEqual({ status: "error", error: "not_found", given: EMAIL_ID });
  });
});
