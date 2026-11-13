import { describe, expect, it, vi } from "vitest";
import {
  decideRoutableKeysNotice,
  EMPTY_ROUTABLE_KEYS_RECORD,
  type KeptOutKey,
  parseRoutableKeysRecord,
  ROUTABLE_KEYS_DEDUPE_KEY,
  type RoutableKeysDeps,
  type RoutableKeysRecord,
  redeemRoutableGrant,
  ROUTABLE_GRANT_TTL_MS,
  routableKeysMessage,
  routableKeysPrompt,
  runRoutableKeysCheck,
} from "./routable-keys-notice.js";

const GRANT = "grant-0123456789abcdef"; // secret-scan-ok -- a fixture grant, not a credential
const INVENTED = "made-up-by-an-agent-0123"; // secret-scan-ok -- a fixture grant, not a credential
const WORK: KeptOutKey = { profileId: "anthropic:work", provider: "anthropic", subject: "Anthropic (work)" };
const OPENAI: KeptOutKey = { profileId: "openai:key", provider: "openai", subject: "OpenAI" };

function deps(input: Omit<Partial<RoutableKeysDeps>, "keys"> & { keys: KeptOutKey[]; record?: RoutableKeysRecord }) {
  const { keys, record: seed, ...over } = input;
  let record: RoutableKeysRecord = seed ?? EMPTY_ROUTABLE_KEYS_RECORD;
  const calls = {
    notify: vi.fn(async () => ({ requestId: "req-1" })),
    cancel: vi.fn(async () => undefined),
    keepRoutable: vi.fn(async () => undefined),
    writeRecord: vi.fn(async (next: typeof record) => {
      record = next;
    }),
  };
  const full: RoutableKeysDeps = {
    keys: () => keys,
    newToken: () => GRANT,
    now: () => 1_000_000,
    readRecord: async () => record,
    writeRecord: calls.writeRecord,
    keepRoutable: calls.keepRoutable,
    notify: calls.notify,
    cancel: calls.cancel,
    isPending: () => false,
    ...over,
  };
  return { full, calls, record: () => record };
}

describe("the routable-keys notice", () => {
  it("names each key once, and nothing when there is none or every one was named", () => {
    expect(decideRoutableKeysNotice({ record: EMPTY_ROUTABLE_KEYS_RECORD, keys: [] })).toEqual({ action: "none" });
    const first = decideRoutableKeysNotice({ record: EMPTY_ROUTABLE_KEYS_RECORD, keys: [WORK, OPENAI] });
    expect(first).toMatchObject({ action: "notify", keys: [WORK, OPENAI] });
    if (first.action !== "notify") {
      throw new Error("expected a notice");
    }
    expect(decideRoutableKeysNotice({ record: first.record, keys: [WORK, OPENAI] })).toEqual({ action: "none" });
    const later = decideRoutableKeysNotice({
      record: first.record,
      keys: [WORK, OPENAI, { ...WORK, profileId: "anthropic:two" }],
    });
    expect(later).toMatchObject({ action: "notify", keys: [{ profileId: "anthropic:two" }] });
  });

  it("keeps the keys routable and says nothing when the upgrade does not take the new default", () => {
    expect(
      decideRoutableKeysNotice({ record: EMPTY_ROUTABLE_KEYS_RECORD, keys: [WORK], takeNewDefault: false }),
    ).toMatchObject({
      action: "keep_routable",
      keys: [WORK],
    });
  });

  it("raises one bell notice with a button that makes them routable, then remembers it", async () => {
    const { full, calls, record } = deps({ keys: [WORK, OPENAI] });
    await runRoutableKeysCheck(full);
    expect(calls.cancel).toHaveBeenCalledWith(ROUTABLE_KEYS_DEDUPE_KEY, "superseded");
    expect(calls.notify).toHaveBeenCalledTimes(1);
    const sent = (calls.notify.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(sent.message).toBe(routableKeysMessage([WORK, OPENAI]));
    expect(sent.prompt).toBe(routableKeysPrompt([WORK, OPENAI], GRANT));
    expect(sent).toMatchObject({
      buttonLabel: "Make them routable",
      hidden: true,
      dedupeKey: ROUTABLE_KEYS_DEDUPE_KEY,
    });
    expect(record()).toMatchObject({
      announced: ["anthropic:work", "openai:key"],
      requestId: "req-1",
      grants: [{ token: GRANT, profileIds: ["anthropic:work", "openai:key"] }],
    });

    // The next boot finds the same keys and says nothing.
    await runRoutableKeysCheck(full);
    expect(calls.notify).toHaveBeenCalledTimes(1);
  });

  it("names every key and the way to place it in the agent's first message, and no secret", () => {
    const prompt = routableKeysPrompt([WORK], GRANT);
    expect(prompt).toContain("action=set_place");
    expect(prompt).toContain("profileId anthropic:work");
    expect(prompt).toContain(`grant: ${GRANT}`);
    expect(routableKeysMessage([WORK, OPENAI])).toContain("Anthropic (work) and OpenAI bill per token");
  });

  it("swallows a failure, so a diagnostic never costs a boot", async () => {
    const { full } = deps({
      keys: [WORK],
      notify: async () => {
        throw new Error("bell down");
      },
    });
    await expect(runRoutableKeysCheck(full)).resolves.toBeUndefined();
  });

  it("reads a damaged record as an empty one", () => {
    expect(parseRoutableKeysRecord("nonsense")).toEqual(EMPTY_ROUTABLE_KEYS_RECORD);
    expect(parseRoutableKeysRecord({ announced: ["a", 3, ""], requestId: 9 })).toEqual({
      version: 1,
      announced: ["a"],
    });
  });
});

describe("the grant that only the notice's chat holds", () => {
  const grantRecord = (at: number) => ({
    version: 1 as const,
    announced: ["anthropic:work", "openai:key"],
    grants: [{ token: GRANT, profileIds: ["anthropic:work", "openai:key"], at }],
  });

  function holder(at: number, now = at + 1000) {
    let record: RoutableKeysRecord = grantRecord(at);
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
    expect(parseRoutableKeysRecord({ announced: [], grants: [{ token: "short", profileIds: ["a"], at: 1 }] })).toEqual({
      version: 1,
      announced: [],
    });
  });
});
