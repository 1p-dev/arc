import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCronPayloadOutcome } from "../../cron/isolated-agent/helpers.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { buildEmbeddedRunPayloads } from "../pi-embedded-runner/run/payloads.js";
import { subscribeEmbeddedPiSession } from "../pi-embedded-subscribe.js";
import { describeRefusedTurn } from "./refused-turn.js";
import { forgetTurnActed, noteTurnRunStarts, turnMayHaveActed, watchTurnAttempt } from "./turn-acted.js";

const RUN = "run-refused-turn";
const ID = "openai:key";

afterEach(() => forgetTurnActed(RUN));

function refused(ownMessage: boolean) {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [ID]: {
        type: "api_key",
        provider: "openai",
        key: "sk-test", // secret-scan-ok: inert fixture
        metadata: { displayName: "Work" },
      },
    },
    usageStats: { [ID]: { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "weekly-limit" } },
  };
  return describeRefusedTurn({
    cfg: undefined,
    store,
    provider: "openai",
    model: "gpt-6.3-astra",
    error: "429 usage limit reached",
    reason: "rate_limit",
    profileId: ID,
    requiresImageInput: false,
    requiresTools: true,
    context: { outside: false, unattended: !ownMessage },
    sandboxed: false,
    runId: RUN,
    ownMessage,
  });
}

/** What a job's delivery sends to its contact or group, from the reply the runner builds. */
function delivered(failureText: string | undefined): string {
  const lastAssistant = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "429 usage limit reached",
    content: [],
  } as unknown as AssistantMessage;
  const payloads = buildEmbeddedRunPayloads({
    assistantTexts: [],
    toolMetas: [],
    lastAssistant,
    sessionKey: "agent:main:cron:job",
    inlineToolResultsAllowed: false,
    ...(failureText ? { failureText } : {}),
  } as Parameters<typeof buildEmbeddedRunPayloads>[0]);
  return JSON.stringify(resolveCronPayloadOutcome({ payloads }).deliveryPayloads);
}

describe("a turn's first refusal", () => {
  it("names the account to the owner whose message it answers", () => {
    expect(refused(true)?.text).toContain("Work: weekly limit reached");
  });

  it("sends a scheduled job's contact no account's name, and keeps the lines in the card's data", () => {
    const job = refused(false);
    expect(job?.text).toBeUndefined();
    expect(job?.card.noAnswer?.accounts).toMatchObject([{ name: "Work", reason: "usage_limit" }]);
    expect(job?.card.message).not.toContain("Work");
    expect(delivered(job?.text)).not.toContain("Work");
  });

  it("replaces raw provider error text in refusedTurn card attempts with generic copy in sandboxed sessions", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [ID]: {
          type: "api_key",
          provider: "openai",
          key: "sk-test", // secret-scan-ok: inert fixture
          metadata: { displayName: "Work" },
        },
      },
      usageStats: { [ID]: { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "weekly-limit" } },
    };
    const res = describeRefusedTurn({
      cfg: undefined,
      store,
      provider: "openai",
      model: "gpt-6.3-astra",
      error: "429 usage limit reached for robin@example.com (Work)",
      reason: "rate_limit",
      profileId: ID,
      requiresImageInput: false,
      requiresTools: true,
      context: { outside: false, unattended: false },
      sandboxed: true,
      runId: RUN,
      ownMessage: false,
    });
    expect(res?.card.attempts[0]?.error).toBe("The request to OpenAI failed.");
    expect(JSON.stringify(res)).not.toContain("robin@example.com");
  });
});

describe("a turn that starts over after a compaction", () => {
  it("still counts as one that may have acted", () => {
    const listeners: Array<(event: unknown) => void> = [];
    const session = {
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return vi.fn();
      },
    } as unknown as Parameters<typeof subscribeEmbeddedPiSession>[0]["session"];
    noteTurnRunStarts(RUN, false);
    const attempt = watchTurnAttempt(RUN);
    const subscription = subscribeEmbeddedPiSession({ session, runId: RUN });
    const emit = (event: unknown) => listeners.forEach((listener) => listener(event));
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Sent it." }] } });
    emit({ type: "auto_compaction_end", willRetry: true });
    expect(subscription.assistantTexts).toEqual([]);
    attempt.ended(false);
    expect(turnMayHaveActed(RUN, true)).toBe(true);
  });
});
