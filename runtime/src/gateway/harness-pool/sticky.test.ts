import { beforeEach, describe, expect, it } from "vitest";
import {
  admitConversation,
  forgetStickyAccount,
  forgetStickyAccountsForKey,
  forgetStickyAccountsForTests,
  MAX_CONVERSATIONS_PER_KEY,
  rememberStickyAccount,
  stickyAccountOf,
} from "./sticky.js";

// The endpoint's memory of a harness conversation's account (account placement part 5): the key plus the harness's
// own conversation id where it names one, else the key alone.

const A = "5c589462-0b7e-4f0e-9d0a-6b1f2c3d4e5f";
const B = "9d1e7a20-1111-4222-8333-444455556666";

beforeEach(() => {
  forgetStickyAccountsForTests();
});

describe("the harness pin in memory", () => {
  it("holds each conversation of a key to its own account, and the key alone to another", () => {
    rememberStickyAccount("ak_1", "anthropic", "d1", A);
    rememberStickyAccount("ak_1", "anthropic", "d2", B);
    rememberStickyAccount("ak_1", "anthropic", "d3");
    expect(stickyAccountOf("ak_1", "anthropic", A)).toBe("d1");
    expect(stickyAccountOf("ak_1", "anthropic", B)).toBe("d2");
    expect(stickyAccountOf("ak_1", "anthropic")).toBe("d3");
    expect(stickyAccountOf("ak_2", "anthropic", A)).toBeUndefined();
  });

  it("forgets one conversation and leaves the rest", () => {
    rememberStickyAccount("ak_1", "anthropic", "d1", A);
    rememberStickyAccount("ak_1", "anthropic", "d2", B);
    forgetStickyAccount("ak_1", "anthropic", A);
    expect(stickyAccountOf("ak_1", "anthropic", A)).toBeUndefined();
    expect(stickyAccountOf("ak_1", "anthropic", B)).toBe("d2");
  });

  it("forgets every provider, conversation, and admitted-conversation slot for a key on reset, leaving other keys intact", () => {
    rememberStickyAccount("ak_1", "anthropic", "d1", A);
    rememberStickyAccount("ak_1", "anthropic", "d2");
    rememberStickyAccount("ak_1", "openai-codex", "c1");
    rememberStickyAccount("ak_2", "anthropic", "d3", A);
    for (let i = 0; i < MAX_CONVERSATIONS_PER_KEY; i += 1) {
      expect(admitConversation("ak_1", "anthropic", `conv-${i}`)).toBe(`conv-${i}`);
    }
    expect(admitConversation("ak_1", "anthropic", "conv-overflow")).toBeUndefined();

    forgetStickyAccountsForKey("ak_1");
    expect(stickyAccountOf("ak_1", "anthropic", A)).toBeUndefined();
    expect(stickyAccountOf("ak_1", "anthropic")).toBeUndefined();
    expect(stickyAccountOf("ak_1", "openai-codex")).toBeUndefined();
    expect(admitConversation("ak_1", "anthropic", "conv-fresh")).toBe("conv-fresh");
    expect(stickyAccountOf("ak_2", "anthropic", A)).toBe("d3");
  });
});
