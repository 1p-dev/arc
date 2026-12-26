import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { pickedAccountEnd } from "./picked-account-end.js";

const chat = (over: Partial<SessionEntry> = {}, agent = "claude"): SessionEntry =>
  ({
    sessionId: "s",
    updatedAt: 1,
    acp: { agent },
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-5",
    authProfileOverride: "anthropic:sam@example.com", // pii-ok
    authProfileOverrideSource: "user",
    ...over,
  }) as SessionEntry;
const without = { authProfileOverride: undefined, authProfileOverrideSource: undefined };

describe("the end of the account named for a harness chat", () => {
  it("is said with the provider's name, and no id or email", () => {
    const said = pickedAccountEnd(chat(), chat(without));
    expect(said).toContain("no longer applies: its pool's accounts pay now");
    expect(said).not.toContain("sam@example.com"); // pii-ok
  });

  it.each([
    ["the chat still has it", chat(), chat({ modelOverride: "claude-sonnet-5" })],
    ["another account is named in its place", chat(), chat({ authProfileOverride: "anthropic:home" })],
    ["none was named", chat(without), chat(without)],
    ["the runtime had chosen it", chat({ authProfileOverrideSource: "auto" }), chat(without)],
    ["the harness takes no named account", chat({}, "codex"), chat(without, "codex")],
  ])("is not said when %s", (_label, before, after) => {
    expect(pickedAccountEnd(before, after)).toBeUndefined();
  });
});
