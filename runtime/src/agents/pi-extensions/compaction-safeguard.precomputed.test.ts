import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { describe, expect, it, vi } from "vitest";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "./compaction-safeguard.js";

/**
 * A live attempt can make the summary itself, from the turn's own request, and
 * hand it over with the entry its kept part starts at
 * (private-repo/1p/plans/compaction-cache-reuse). The safeguard then writes
 * that summary as it is: it sends nothing to a model.
 */

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function registerHandler(): Handler {
  let handler: Handler | undefined;
  compactionSafeguardExtension({
    on: (event: string, registered: Handler) => {
      if (event === "session_before_compact") {
        handler = registered;
      }
    },
  } as unknown as ExtensionAPI);
  if (!handler) {
    throw new Error("the safeguard registered no session_before_compact handler");
  }
  return handler;
}

function entry(id: string, parentId: string | null, at: number, message: Record<string, unknown>) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: new Date(at).toISOString(),
    message: { ...message, timestamp: at },
  };
}

/** One long run: an ask, two tool steps, and a third reply still to be answered. */
function branch() {
  return [
    entry("u-1", null, 1_000, { role: "user", content: "write the report" }),
    entry("a-1", "u-1", 2_000, {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
    }),
    entry("t-1", "a-1", 3_000, {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "notes" }],
    }),
    entry("a-2", "t-1", 4_000, {
      role: "assistant",
      content: [{ type: "toolCall", id: "c2", name: "read", arguments: {} }],
    }),
    entry("t-2", "a-2", 5_000, {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "read",
      content: [{ type: "text", text: "more" }],
    }),
  ];
}

function event(branchEntries: ReturnType<typeof branch>) {
  return {
    // Pi's own preparation, which the forced cut replaces.
    preparation: {
      messagesToSummarize: [branchEntries[0].message] as unknown as AgentMessage[],
      turnPrefixMessages: [] as AgentMessage[],
      firstKeptEntryId: "a-1",
      isSplitTurn: false,
      tokensBefore: 4_321, // secret-scan-ok -- token count
      fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
      settings: {},
    },
    branchEntries,
    customInstructions: "",
    signal: new AbortController().signal,
  };
}

function context(sessionManager: object) {
  const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true, apiKey: "unused", headers: {} })); // secret-scan-ok -- test fixture
  return { ctx: { model: undefined, sessionManager, modelRegistry: { getApiKeyAndHeaders } }, getApiKeyAndHeaders };
}

const SUMMARY = "## Goal\n- write the report\n\n## Next steps\n- read the last file";
const NOTE_REPEATS =
  "Note from the runtime: the messages just after this summary repeat, word for word, the latest part of what it " +
  "covers, so a step both show happened once. A request to compact straight after them is the one this compaction " +
  "answered, not a second compaction.";
const NOTE_NOTHING_REPEATED =
  "Note from the runtime: a request to compact straight after this summary is the one this compaction answered, " +
  "not a second compaction.";

describe("the safeguard with a summary the attempt already made", () => {
  it("writes that summary at a cut in the middle of the turn, with no compactor call", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-1",
      forcedFirstKeptEntryId: "a-2",
      precomputedSummary: SUMMARY,
    });
    const { ctx, getApiKeyAndHeaders } = context(sessionManager);

    const result = (await registerHandler()(event(branch()), ctx)) as {
      compaction?: {
        summary: string;
        firstKeptEntryId: string;
        tokensBefore: number;
        details?: Record<string, unknown>;
      };
    };

    // Nothing kept is covered by the summary, so the note speaks only of the request to compact.
    expect(result.compaction?.summary).toBe(`${SUMMARY}\n\n${NOTE_NOTHING_REPEATED}`);
    expect(result.compaction?.firstKeptEntryId).toBe("a-2");
    expect(result.compaction?.tokensBefore).toBe(4_321);
    expect(result.compaction?.details).toMatchObject({
      operationId: "op-1",
      // What the summary replaces: the ask and the first tool step.
      coveredRange: { firstEntryId: "u-1", lastEntryId: "t-1", fromTs: 1_000, toTs: 3_000 },
    });
    expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
  });

  it("refuses a cut at a tool result, which must stay with its call", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-2",
      forcedFirstKeptEntryId: "t-1",
      precomputedSummary: SUMMARY,
    });
    const { ctx } = context(sessionManager);

    expect(await registerHandler()(event(branch()), ctx)).toEqual({ cancel: true });
  });
});

/**
 * Whichever cut was chosen, the continued conversation opens with about the
 * configured minimum of the old one, word for word, holding a reply
 * (operator, 2026-11-11).
 */
describe("the safeguard's minimum kept part", () => {
  const words = (label: string) => `${label} `.repeat(80); // about 80 tokens each
  /** Two asks; the second is worked through with one tool step and answered. */
  function longerBranch() {
    return [
      entry("u-1", null, 1_000, { role: "user", content: words("first") }),
      entry("a-1", "u-1", 2_000, { role: "assistant", content: [{ type: "text", text: words("answer") }] }),
      entry("u-2", "a-1", 3_000, { role: "user", content: words("second") }),
      entry("a-2", "u-2", 4_000, {
        role: "assistant",
        content: [
          { type: "text", text: words("r") },
          { type: "toolCall", id: "c2", name: "read", arguments: {} },
        ],
        stopReason: "toolUse",
      }),
      entry("t-2", "a-2", 5_000, {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "read",
        content: [{ type: "text", text: words("file") }],
      }),
      entry("a-3", "t-2", 6_000, { role: "assistant", content: [{ type: "text", text: words("done") }] }),
    ];
  }
  function eventCutAt(firstKeptEntryId: string) {
    const base = event(longerBranch() as unknown as ReturnType<typeof branch>);
    return { ...base, preparation: { ...base.preparation, firstKeptEntryId } };
  }
  type Written = { compaction?: { summary: string; firstKeptEntryId: string; details?: Record<string, unknown> } };

  it("moves a forced cut that keeps only the last reply back to the step before it", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-3",
      forcedFirstKeptEntryId: "a-3",
      precomputedSummary: SUMMARY,
      keptPartMinimumTokens: 200, // secret-scan-ok -- token count
    });
    const { ctx } = context(sessionManager);

    const result = (await registerHandler()(eventCutAt("a-1"), ctx)) as Written;

    // The reply that made the call starts the kept part, so its result stays with it.
    expect(result.compaction?.firstKeptEntryId).toBe("a-2");
    expect(result.compaction?.details).toMatchObject({
      coveredRange: { firstEntryId: "u-1", lastEntryId: "u-2" },
    });
    // The summary covers up to a-3, so the kept part shows its end again: the
    // note says so, or the next reply counts those steps, and the compaction, twice.
    expect(result.compaction?.summary).toBe(`${SUMMARY}\n\n${NOTE_REPEATS}`);
  });

  it("carries no note a summary copied from the earlier one, only its own", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-3b",
      forcedFirstKeptEntryId: "a-3",
      precomputedSummary: `${SUMMARY}\n\n${NOTE_REPEATS}\n`,
      keptPartMinimumTokens: 200, // secret-scan-ok -- token count
    });
    const { ctx } = context(sessionManager);

    const result = (await registerHandler()(eventCutAt("a-1"), ctx)) as Written;

    expect(result.compaction?.summary).toBe(`${SUMMARY}\n\n${NOTE_REPEATS}`);
  });

  it("moves a cut Pi chose itself in the same way", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-4",
      precomputedSummary: SUMMARY,
      keptPartMinimumTokens: 200, // secret-scan-ok -- token count
    });
    const { ctx } = context(sessionManager);

    const result = (await registerHandler()(eventCutAt("a-3"), ctx)) as Written;

    expect(result.compaction?.firstKeptEntryId).toBe("a-2");
  });

  it("leaves a cut alone when it already keeps the minimum and a reply", async () => {
    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-5",
      forcedFirstKeptEntryId: "a-2",
      precomputedSummary: SUMMARY,
      keptPartMinimumTokens: 200, // secret-scan-ok -- token count
    });
    const { ctx } = context(sessionManager);

    const result = (await registerHandler()(eventCutAt("a-1"), ctx)) as Written;

    expect(result.compaction?.firstKeptEntryId).toBe("a-2");
  });

  it("redacts run_notice callback URLs from precomputed and fallback compaction summaries", async () => {
    const syntheticSlug = "rn_SafeguardSynth0123456789"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";

    const sessionManager = {};
    setCompactionSafeguardRuntime(sessionManager, {
      activeOperationId: "op-redact-precomputed",
      forcedFirstKeptEntryId: "a-2",
      precomputedSummary: `Waiting on ${syntheticUrl} with RUN_ON_NOTIFY_URL=${syntheticUrl} beside ${telephonyUrl}`,
    });
    const { ctx } = context(sessionManager);

    const precomputed = (await registerHandler()(event(branch()), ctx)) as Written;
    expect(precomputed.compaction?.summary).not.toContain(syntheticSlug);
    expect(precomputed.compaction?.summary).toContain("https://arc.example.com/webhooks/***");
    expect(precomputed.compaction?.summary).toContain("RUN_ON_NOTIFY_URL=***");
    expect(precomputed.compaction?.summary).toContain(telephonyUrl);

    const fallbackEvent = {
      preparation: {
        messagesToSummarize: [] as unknown as AgentMessage[],
        turnPrefixMessages: [] as AgentMessage[],
        firstKeptEntryId: "a-1",
        isSplitTurn: false,
        tokensBefore: 100, // secret-scan-ok -- token count
        previousSummary: `Previous ${syntheticUrl} and ${telephonyUrl}`,
        fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
        settings: {},
      },
      branchEntries: [],
      customInstructions: "",
      signal: new AbortController().signal,
    };
    const fallback = (await registerHandler()(fallbackEvent, context({}).ctx)) as Written;
    expect(fallback.compaction?.summary).not.toContain(syntheticSlug);
    expect(fallback.compaction?.summary).toContain("https://arc.example.com/webhooks/***");
    expect(fallback.compaction?.summary).toContain(telephonyUrl);
  });
});
