import { describe, expect, it, vi } from "vitest";
import {
  announceKeptOutKeys,
  EMPTY_ROUTABLE_KEYS_RECORD,
  type KeyToPlace,
  parseRoutableKeysRecord,
  placeExistingKeys,
  redeemRoutableGrant,
  ROUTABLE_GRANT_TTL_MS,
  ROUTABLE_KEYS_DEDUPE_KEY,
  type RoutableKeysDeps,
  type RoutableKeysRecord,
  routableKeysMessage,
  routableKeysPrompt,
  runRoutableKeysCheck,
} from "./routable-keys-notice.js";

const GRANT = "grant-0123456789abcdef"; // secret-scan-ok -- a fixture grant, not a credential
const INVENTED = "made-up-by-an-agent-0123"; // secret-scan-ok -- a fixture grant, not a credential
const WORK: KeyToPlace = {
  profileId: "anthropic:work",
  provider: "anthropic",
  subject: "Claude (work)",
  place: "not_routable",
};
const OPENAI: KeyToPlace = { profileId: "openai:key", provider: "openai", subject: "OpenAI", place: "not_routable" };
const GOOGLE: KeyToPlace = { profileId: "google:key", provider: "google", subject: "Google", place: "routable" };

function harness(keys: KeyToPlace[], seed?: RoutableKeysRecord) {
  let record: RoutableKeysRecord = seed ?? EMPTY_ROUTABLE_KEYS_RECORD;
  const calls = {
    notify: vi.fn(async () => ({ requestId: "req-1" })),
    cancel: vi.fn(async () => undefined),
    place: vi.fn(async () => undefined),
  };
  const deps: RoutableKeysDeps = {
    keysToPlace: () => keys,
    newToken: () => GRANT,
    now: () => 1_000_000,
    readRecord: async () => record,
    writeRecord: async (next) => {
      record = next;
    },
    place: calls.place,
    notify: calls.notify,
    cancel: calls.cancel,
    isPending: () => false,
  };
  return { deps, calls, record: () => record };
}

describe("a key whose place can't be saved at boot", () => {
  it("keeps no other key from its place, is in no notice, and is tried again at the next boot", async () => {
    const { deps, calls, record } = harness([WORK, OPENAI, GOOGLE]);
    calls.place.mockRejectedValueOnce(new Error("disk full"));
    expect((await placeExistingKeys(deps)).keptOut.map((key) => key.profileId)).toEqual([OPENAI.profileId]);
    expect(calls.place).toHaveBeenCalledTimes(3);
    expect(record().placed).not.toBe(true);
    expect(record().pending.map((key) => key.profileId)).toEqual([OPENAI.profileId]);

    expect((await placeExistingKeys(deps)).keptOut.map((key) => key.profileId)).toContain(WORK.profileId);
    expect(record().placed).toBe(true);
    expect(
      record()
        .pending.map((key) => key.profileId)
        .toSorted(),
    ).toEqual([WORK.profileId, OPENAI.profileId].toSorted());
  });

  it("names the keys that belong out of chat and were not saved, and no key that belongs on", async () => {
    const { deps, calls } = harness([WORK, OPENAI, GOOGLE]);
    calls.place.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(undefined);
    calls.place.mockRejectedValueOnce(new Error("disk full"));
    expect([...(await placeExistingKeys(deps)).chatStaysOff]).toEqual([WORK.profileId]);
    expect([...(await placeExistingKeys(deps)).chatStaysOff]).toEqual([]);
  });

  it("names them too when the step stops before it places any", async () => {
    const { deps, calls } = harness([WORK, GOOGLE]);
    const full = async () => {
      throw new Error("disk full");
    };
    expect([...(await placeExistingKeys({ ...deps, writeRecord: full })).chatStaysOff]).toEqual([WORK.profileId]);
    expect(calls.place).not.toHaveBeenCalled();
  });
});

describe("the upgrade places the API keys already connected, once", () => {
  it("places each key by the rule and remembers the ones placed not routable", async () => {
    const { deps, calls, record } = harness([WORK, OPENAI, GOOGLE]);
    const { keptOut: kept } = await placeExistingKeys(deps);
    expect(calls.place.mock.calls).toEqual([
      ["anthropic:work", "not_routable"],
      ["openai:key", "not_routable"],
      ["google:key", "routable"],
    ]);
    expect(kept.map((key) => key.profileId)).toEqual(["anthropic:work", "openai:key"]);
    expect(record().pending.map((key) => key.profileId)).toEqual(["anthropic:work", "openai:key"]);
  });

  it("runs once per instance: a later boot places nothing, whatever reached the store since", async () => {
    const { deps, calls, record } = harness([WORK]);
    await placeExistingKeys(deps);
    expect(record().placed).toBe(true);
    calls.place.mockClear();
    expect((await placeExistingKeys(deps)).keptOut).toEqual([]);
    expect(calls.place).not.toHaveBeenCalled();
  });

  it("holds what the notice must name before it places anything", async () => {
    const { deps, calls, record } = harness([WORK]);
    calls.place.mockImplementationOnce(async () => {
      expect(record().pending.map((key) => key.profileId)).toEqual(["anthropic:work"]);
    });
    await placeExistingKeys(deps);
    expect(calls.place).toHaveBeenCalledTimes(1);
  });

  it("raises one bell notice with a button that makes them routable, then forgets them", async () => {
    const { deps, calls, record } = harness([WORK, OPENAI, GOOGLE]);
    await runRoutableKeysCheck(deps);
    expect(calls.cancel).toHaveBeenCalledWith(ROUTABLE_KEYS_DEDUPE_KEY, "superseded");
    expect(calls.notify).toHaveBeenCalledTimes(1);
    const sent = (calls.notify.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    const named = [WORK, OPENAI].map(({ profileId, provider, subject }) => ({ profileId, provider, subject }));
    expect(sent.message).toBe(routableKeysMessage(named));
    expect(sent.prompt).toBe(routableKeysPrompt(named, GRANT));
    expect(sent).toMatchObject({
      buttonLabel: "Make them routable",
      hidden: true,
      dedupeKey: ROUTABLE_KEYS_DEDUPE_KEY,
    });
    expect(record()).toMatchObject({
      pending: [],
      requestId: "req-1",
      grants: [{ token: GRANT, profileIds: ["anthropic:work", "openai:key"] }],
    });
    // The next boot places nothing and says nothing.
    await announceKeptOutKeys(deps);
    expect(calls.notify).toHaveBeenCalledTimes(1);
  });

  it("says nothing when every key went in routable", async () => {
    const { deps, calls } = harness([GOOGLE]);
    await runRoutableKeysCheck(deps);
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it("names every key and the way to place it in the agent's first message, and no secret", () => {
    const prompt = routableKeysPrompt([WORK], GRANT);
    expect(prompt).toContain("action=set_place");
    expect(prompt).toContain("profileId anthropic:work");
    expect(prompt).toContain(`grant: ${GRANT}`);
    expect(routableKeysMessage([WORK, OPENAI])).toContain("Claude (work) and OpenAI bill per use");
  });

  it("swallows a failure, so a diagnostic never costs a boot", async () => {
    const { deps } = harness([WORK]);
    const broken: RoutableKeysDeps = {
      ...deps,
      notify: async () => {
        throw new Error("bell down");
      },
    };
    await expect(runRoutableKeysCheck(broken)).resolves.toBeUndefined();
  });

  it("reads a damaged record as an empty one", () => {
    expect(parseRoutableKeysRecord("nonsense")).toEqual(EMPTY_ROUTABLE_KEYS_RECORD);
    expect(
      parseRoutableKeysRecord({
        pending: [{ profileId: "a:b", provider: "a", subject: "A" }, { profileId: 3 }],
        requestId: 9,
      }),
    ).toEqual({ version: 1, pending: [{ profileId: "a:b", provider: "a", subject: "A" }] });
  });
});

describe("the grant that only the notice's chat holds", () => {
  const grantRecord = (at: number): RoutableKeysRecord => ({
    version: 1,
    pending: [],
    grants: [{ token: GRANT, profileIds: ["anthropic:work", "openai:key"], at }],
  });

  function holder(at: number, now = at + 1000) {
    let record = grantRecord(at);
    return {
      deps: {
        readRecord: async () => record,
        writeRecord: async (next: RoutableKeysRecord) => {
          record = next;
        },
        now: () => now,
      },
      record: () => record,
    };
  }

  it("lets each named account be made routable once", async () => {
    const { deps, record } = holder(5_000);
    expect(await redeemRoutableGrant({ token: GRANT, profileId: "anthropic:work" }, deps)).toBe(true);
    expect(await redeemRoutableGrant({ token: GRANT, profileId: "anthropic:work" }, deps)).toBe(false);
    expect(record().grants?.[0]?.profileIds).toEqual(["openai:key"]);
    expect(await redeemRoutableGrant({ token: GRANT, profileId: "openai:key" }, deps)).toBe(true);
    expect(record().grants).toEqual([]);
  });

  it("refuses a token the notice never minted, an account it did not name, and a lapsed grant", async () => {
    const { deps } = holder(5_000);
    expect(await redeemRoutableGrant({ token: INVENTED, profileId: "anthropic:work" }, deps)).toBe(false);
    expect(await redeemRoutableGrant({ token: GRANT, profileId: "xai:other" }, deps)).toBe(false);
    const lapsed = holder(5_000, 5_000 + ROUTABLE_GRANT_TTL_MS + 1);
    expect(await redeemRoutableGrant({ token: GRANT, profileId: "anthropic:work" }, lapsed.deps)).toBe(false);
  });

  it("reads a damaged grant as none", () => {
    expect(parseRoutableKeysRecord({ pending: [], grants: [{ token: "short", profileIds: ["a"], at: 1 }] })).toEqual({
      version: 1,
      pending: [],
    });
  });
});
