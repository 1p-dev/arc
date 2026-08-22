/**
 * #573, the failure card's half. `failedProviderOf` names the provider a
 * failure card blames and from which its "switch to another provider" targets
 * are computed. A bare model id under two providers used to name whichever
 * row came first in list order -- so a codex failure could be blamed on openai
 * and the switch targets computed from that wrong name.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => null,
  useChatModelSendRef: () => ({ current: null }),
}));

import { failedProviderOf } from "@/components/assistant-ui/thread/cards";

const MODELS = [
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai", contextWindow: 1_050_000 },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai-codex", contextWindow: 372_000 },
  { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic", contextWindow: 1_000_000 },
] as never[];

const NEUTRAL = "Request failed with status 500";

describe("failedProviderOf on a model id served by two providers", () => {
  it("names the serving provider, not the first row, when the failure carries a bare id", () => {
    expect(failedProviderOf("gpt-5.6-terra", NEUTRAL, MODELS, "openai-codex")).toBe("openai-codex");
    expect(failedProviderOf("gpt-5.6-terra", NEUTRAL, MODELS, "openai")).toBe("openai");
  });

  it("does not guess a provider from an ambiguous bare id with no serving provider", () => {
    // The message is neutral, so nothing else can name one: the card must
    // say nothing rather than blame the first row.
    expect(failedProviderOf("gpt-5.6-terra", NEUTRAL, MODELS, null)).toBeUndefined();
    expect(failedProviderOf("gpt-5.6-terra", NEUTRAL, MODELS)).toBeUndefined();
  });

  it("keeps today's behaviour for a bare id that matches one row", () => {
    expect(failedProviderOf("claude-opus-5", NEUTRAL, MODELS)).toBe("anthropic");
  });

  it("a provider-qualified id is authoritative and needs no lookup", () => {
    expect(failedProviderOf("openai-codex/gpt-5.6-terra", NEUTRAL, MODELS, "openai")).toBe("openai-codex");
  });
});
