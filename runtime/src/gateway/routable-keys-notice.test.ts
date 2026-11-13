import { describe, expect, it, vi } from "vitest";
import {
  decideRoutableKeysNotice,
  EMPTY_ROUTABLE_KEYS_RECORD,
  type KeptOutKey,
  parseRoutableKeysRecord,
  ROUTABLE_KEYS_DEDUPE_KEY,
  type RoutableKeysDeps,
  routableKeysMessage,
  routableKeysPrompt,
  runRoutableKeysCheck,
} from "./routable-keys-notice.js";

const WORK: KeptOutKey = { profileId: "anthropic:work", provider: "anthropic", subject: "Anthropic (work)" };
const OPENAI: KeptOutKey = { profileId: "openai:key", provider: "openai", subject: "OpenAI" };

function deps(
  over: Partial<RoutableKeysDeps> & { keys: KeptOutKey[]; record?: ReturnType<typeof parseRoutableKeysRecord> },
) {
  let record = over.record ?? EMPTY_ROUTABLE_KEYS_RECORD;
  const calls = {
    notify: vi.fn(async () => ({ requestId: "req-1" })),
    cancel: vi.fn(async () => undefined),
    keepRoutable: vi.fn(async () => undefined),
    writeRecord: vi.fn(async (next: typeof record) => {
      record = next;
    }),
  };
  const full: RoutableKeysDeps = {
    keys: () => over.keys,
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
    expect(sent.prompt).toBe(routableKeysPrompt([WORK, OPENAI]));
    expect(sent).toMatchObject({
      buttonLabel: "Make them routable",
      hidden: true,
      dedupeKey: ROUTABLE_KEYS_DEDUPE_KEY,
    });
    expect(record()).toMatchObject({ announced: ["anthropic:work", "openai:key"], requestId: "req-1" });

    // The next boot finds the same keys and says nothing.
    await runRoutableKeysCheck(full);
    expect(calls.notify).toHaveBeenCalledTimes(1);
  });

  it("names every key and the way to place it in the agent's first message, and no secret", () => {
    const prompt = routableKeysPrompt([WORK]);
    expect(prompt).toContain("action=set_place");
    expect(prompt).toContain("profileId anthropic:work");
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
