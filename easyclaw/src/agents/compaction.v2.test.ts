import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EASY_COMPACTION_CHECKPOINT_TARGET_CHARS,
  EASY_COMPACTION_HISTORY_TARGET_CHARS,
  extractCompactionReportCitations,
  parseProvisionalCompactionEntryMarkers,
  prefixCompactionMarkerToMessage,
  renderProvisionalCompactionEntryMarker,
} from "./compaction-prompt.js";
import {
  CompactionCheckpointInvalidError,
  __testing,
  assembleCompactionReportFragments,
  generateCompactionReportV2,
  summarizeInStagesV2,
} from "./compaction.js";
import {
  runEasyCompactorCall as productionRunEasyCompactorCall,
  SummaryRequestOverflowError,
} from "./compactor-call.js";

const nonce = "run-1:compact-1";
const model = {
  provider: "test",
  model: "compactor",
  contextWindow: 32_000,
} as unknown as NonNullable<ExtensionContext["model"]>;

function checkpoint(label = "Current state"): string {
  return [
    "## Goal",
    "- Complete the task.",
    "## Progress",
    `- ${label}.`,
    "## Decisions",
    "- Use the v2 carrier.",
    "## Constraints/Rules",
    "- Preserve markers.",
    "## Pending user asks",
    "- Finish the plan.",
    "## Next steps",
    "- Verify the implementation.",
    "## Critical context",
    "- Reports are separate.",
    "## Exact identifiers",
    "- task-id-42",
  ].join("\n");
}

function marker(entryId: string, offsetMinutes: number): string {
  return renderProvisionalCompactionEntryMarker({
    entryId,
    turnNo: offsetMinutes + 1,
    timestamp: Date.parse("2026-08-02T10:00:00Z") + offsetMinutes * 60_000,
    nonce,
  });
}

function markedUser(entryId: string, offsetMinutes: number, text = "source"): AgentMessage {
  return prefixCompactionMarkerToMessage(
    { role: "user", content: text, timestamp: Date.now() },
    marker(entryId, offsetMinutes),
  );
}

function carrierResult(text: string) {
  return {
    text,
    inputTokens: 100,
    outputTokens: 20,
    summaryNotSmaller: false,
    budget: {} as never,
  };
}

function validResponseForEnvelope(envelope: string, label = "Current state"): string {
  const ids = parseProvisionalCompactionEntryMarkers(envelope, { expectedNonce: nonce }).map(
    (entry) => entry.entryId,
  );
  const first = ids[0];
  const last = ids.at(-1);
  const report =
    first && last
      ? `- Important state {"fromEntryId":"${first}","toEntryId":"${last}"}`
      : "- Merge call has no source citations.";
  return `<easy-checkpoint>${checkpoint(label)}</easy-checkpoint>\n<easy-compaction-history>${report}</easy-compaction-history>`;
}

function baseParams(messages: AgentMessage[]) {
  return {
    messages,
    model,
    apiKey: "test", // pragma: allowlist secret
    signal: new AbortController().signal,
    reserveTokens: 4_000,
    maxChunkTokens: 20_000,
    contextWindow: 32_000,
    expectedNonce: nonce,
  };
}

describe("v2 staged compaction", () => {
  afterEach(() => {
    __testing.setRunEasyCompactorCallForTest();
  });

  it("returns separately decoded checkpoint and report artefacts", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) =>
      carrierResult(validResponseForEnvelope(request.userMessage)),
    );
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.checkpoint).toBe(checkpoint());
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([
      expect.objectContaining({
        coveredRange: expect.objectContaining({
          firstEntryId: "entry-a",
          lastEntryId: "entry-b",
        }),
      }),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("removes model-echoed internal locator metadata without discarding the checkpoint", async () => {
    const echoedCheckpoint = checkpoint(
      `Current state ${nonce} ${marker("entry-a", 0)} remains available`,
    );
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) =>
      carrierResult(
        validResponseForEnvelope(request.userMessage).replace(checkpoint(), echoedCheckpoint),
      ),
    );
    __testing.setRunEasyCompactorCallForTest(run);

    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );

    expect(result.checkpoint).toContain("Current state");
    expect(result.checkpoint).toContain("remains available");
    expect(result.checkpoint).not.toContain(nonce);
    expect(result.checkpoint).not.toContain("<easy-entry");
    expect(result.reportStatus).toBe("valid");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("accepts valid artefacts above their soft targets without retrying or going reportless", async () => {
    const oversizedCheckpoint = checkpoint(
      `preserved checkpoint ${"x".repeat(EASY_COMPACTION_CHECKPOINT_TARGET_CHARS)}`,
    );
    const oversizedHistory =
      `- Preserved history ${"y".repeat(EASY_COMPACTION_HISTORY_TARGET_CHARS)}` +
      ' {"fromEntryId":"entry-a","toEntryId":"entry-b"}';
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async () =>
      carrierResult(
        `<easy-checkpoint>${oversizedCheckpoint}</easy-checkpoint>\n` +
          `<easy-compaction-history>${oversizedHistory}</easy-compaction-history>`,
      ),
    );
    __testing.setRunEasyCompactorCallForTest(run);

    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );

    expect(result.checkpoint).toBe(oversizedCheckpoint);
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([expect.objectContaining({ report: oversizedHistory })]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("merges checkpoint stages while keeping report fragments in source order", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      const isMerge = request.systemPrompt.includes("Merge the supplied checkpoint fragments");
      return carrierResult(
        validResponseForEnvelope(request.userMessage, isMerge ? "Merged state" : "Partial state"),
      );
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const long = "source detail ".repeat(120);
    const result = await summarizeInStagesV2({
      ...baseParams([
        markedUser("entry-a", 0, long),
        markedUser("entry-b", 1, long),
        markedUser("entry-c", 2, long),
        markedUser("entry-d", 3, long),
      ]),
      maxChunkTokens: 900,
      parts: 2,
      minMessagesForSplit: 2,
    });
    expect(result.checkpoint).toBe(checkpoint("Merged state"));
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments.map((fragment) => fragment.coveredRange.firstEntryId)).toEqual([
      "entry-a",
      "entry-b",
      "entry-c",
      "entry-d",
    ]);
    expect(result.reportFragments.map((fragment) => fragment.coveredRange.lastEntryId)).toEqual([
      "entry-a",
      "entry-b",
      "entry-c",
      "entry-d",
    ]);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("starts independent staged partials fresh and introduces prior state only at merge", async () => {
    const requests: Array<{ systemPrompt: string; userMessage: string }> = [];
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      requests.push(request);
      return carrierResult(validResponseForEnvelope(request.userMessage));
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const source = "source detail ".repeat(60);
    await summarizeInStagesV2({
      ...baseParams([
        markedUser("entry-a", 0, source),
        markedUser("entry-b", 1, source),
        markedUser("entry-c", 2, source),
        markedUser("entry-d", 3, source),
      ]),
      previousSummary: checkpoint("Prior state"),
      maxChunkTokens: 600,
      parts: 2,
      minMessagesForSplit: 2,
    });

    const initialRequests = requests.filter((request) =>
      request.systemPrompt.includes("Create a new checkpoint from the covered source region."),
    );
    const mergeRequests = requests.filter((request) =>
      request.systemPrompt.includes("Merge the supplied checkpoint fragments"),
    );
    expect(initialRequests).toHaveLength(2);
    expect(
      initialRequests.every((request) => request.userMessage.includes("<previous-summary>\nnone")),
    ).toBe(true);
    expect(mergeRequests).toHaveLength(1);
    expect(mergeRequests[0]?.userMessage).toContain(checkpoint("Prior state"));
  });

  it("keeps report mechanics fixed around a custom carrier template", async () => {
    const requests: Array<{ systemPrompt: string }> = [];
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      requests.push(request);
      return carrierResult(validResponseForEnvelope(request.userMessage));
    });
    __testing.setRunEasyCompactorCallForTest(run);
    await summarizeInStagesV2({
      ...baseParams([markedUser("entry-a", 0)]),
      reportInstructions: "Emphasise decisions and unresolved asks.",
    });
    expect(requests[0]?.systemPrompt).toContain("Operator-owned history-summary content template");
    expect(requests[0]?.systemPrompt).toContain("Emphasise decisions and unresolved asks.");
    expect(requests[0]?.systemPrompt).toContain(
      "with its compact JSON citation at the end of that same line",
    );
  });

  it("keeps the split-prefix contract on independent fragments and their merge", async () => {
    const requests: Array<{ systemPrompt: string; userMessage: string }> = [];
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      requests.push(request);
      return carrierResult(validResponseForEnvelope(request.userMessage));
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const source = "split prefix detail ".repeat(80);
    await summarizeInStagesV2({
      ...baseParams([
        markedUser("entry-a", 0, source),
        markedUser("entry-b", 1, source),
        markedUser("entry-c", 2, source),
        markedUser("entry-d", 3, source),
      ]),
      variant: "split_turn",
      instructionBlocks: ["Operator split focus."],
      maxChunkTokens: 800,
      parts: 2,
      minMessagesForSplit: 2,
    });
    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(
      requests.every((request) => request.systemPrompt.includes("Platform split-prefix contract")),
    ).toBe(true);
    expect(
      requests.every((request) =>
        request.systemPrompt.includes("Additional compaction instructions (subordinate to"),
      ),
    ).toBe(true);
    expect(
      requests.every(
        (request) =>
          request.systemPrompt.indexOf("Operator split focus.") <
          request.systemPrompt.indexOf("Platform split-prefix contract"),
      ),
    ).toBe(true);
    expect(
      requests.filter((request) =>
        request.systemPrompt.includes("Checkpoint this prefix of a split turn"),
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      requests.some((request) =>
        request.systemPrompt.includes("Merge the supplied checkpoint fragments"),
      ),
    ).toBe(true);
  });

  it("uses one bounded history-only retry", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      if (request.systemPrompt.includes("repairing only a compaction history summary")) {
        return carrierResult(
          '<easy-compaction-history>- Fixed {"fromEntryId":"entry-a","toEntryId":"entry-b"}</easy-compaction-history>',
        );
      }
      return carrierResult(
        `<easy-checkpoint>${checkpoint()}</easy-checkpoint>\n<easy-compaction-history>- Forged {"fromEntryId":"unknown","toEntryId":"entry-b"}</easy-compaction-history>`,
      );
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments[0]?.report).toContain("Fixed");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("repairs a missing report without regenerating its valid checkpoint", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) =>
      request.systemPrompt.includes("repairing only a compaction history summary")
        ? carrierResult(
            '<easy-compaction-history>- Fixed {"fromEntryId":"entry-a","toEntryId":"entry-b"}</easy-compaction-history>',
          )
        : carrierResult(`<easy-checkpoint>${checkpoint()}</easy-checkpoint>`),
    );
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.checkpoint).toBe(checkpoint());
    expect(result.reportStatus).toBe("valid");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps a valid checkpoint with an explicit partial history when repair fails", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) =>
      request.systemPrompt.includes("repairing only a compaction history summary")
        ? carrierResult("<easy-compaction-history>- Still uncited</easy-compaction-history>")
        : carrierResult(`<easy-checkpoint>${checkpoint()}</easy-checkpoint>`),
    );
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.checkpoint).toBe(checkpoint());
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([
      expect.objectContaining({
        partial: true,
        report: expect.stringContaining("Semantic history is incomplete"),
      }),
    ]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("drops invalid history after the bounded retry and records its cited gap", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async () =>
      carrierResult(
        `<easy-checkpoint>${checkpoint()}</easy-checkpoint>\n<easy-compaction-history>- No citation</easy-compaction-history>`,
      ),
    );
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([
      expect.objectContaining({
        partial: true,
        report: expect.stringContaining('{"fromEntryId":"entry-a","toEntryId":"entry-b"}'),
      }),
    ]);
    expect(result.reportFragments[0]?.report).not.toContain("No citation");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("preserves valid history across three groups when one repair fails", async () => {
    let middleCalls = 0;
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      const ids = parseProvisionalCompactionEntryMarkers(request.userMessage, {
        expectedNonce: nonce,
      }).map((entry) => entry.entryId);
      const entryId = ids[0]!;
      if (entryId === "entry-b") middleCalls += 1;
      if (entryId === "entry-b" && middleCalls === 2) {
        return carrierResult(
          "<easy-compaction-history>Repair heading without a list item</easy-compaction-history>",
        );
      }
      if (entryId === "entry-b") {
        return carrierResult(
          '<easy-compaction-history>- Preserve middle detail {"fromEntryId":"entry-b","toEntryId":"entry-b"}\n' +
            '- Drop forged detail {"fromEntryId":"unknown","toEntryId":"entry-b"}</easy-compaction-history>',
        );
      }
      return carrierResult(
        `<easy-compaction-history>- Preserve ${entryId} detail {"fromEntryId":"${entryId}","toEntryId":"${entryId}"}</easy-compaction-history>`,
      );
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const messages = [
      markedUser("entry-a", 0, "natural source detail ".repeat(40)),
      markedUser("entry-b", 1, "natural source detail ".repeat(40)),
      markedUser("entry-c", 2, "natural source detail ".repeat(40)),
    ];
    const retryBudget = { remaining: 1 };
    const result = await generateCompactionReportV2({
      ...baseParams(messages),
      checkpoint: checkpoint(),
      maxChunkTokens: 1,
      reportRetryBudget: retryBudget,
    });

    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toHaveLength(3);
    expect(result.reportFragments.map((fragment) => fragment.partial ?? false)).toEqual([
      false,
      true,
      false,
    ]);
    const assembled = assembleCompactionReportFragments({
      fragments: result.reportFragments,
      orderedEntryIds: ["entry-a", "entry-b", "entry-c"],
      operationCoveredRange: {
        firstEntryId: "entry-a",
        lastEntryId: "entry-c",
        fromTs: Date.parse("2026-08-02T10:00:00Z"),
        toTs: Date.parse("2026-08-02T10:02:00Z"),
      },
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.omitted).toBe(true);
    expect(assembled.report).toContain("Preserve entry-a detail");
    expect(assembled.report).toContain("Preserve middle detail");
    expect(assembled.report).toContain("Semantic history is incomplete");
    expect(assembled.report).toContain("Preserve entry-c detail");
    expect(assembled.report).not.toContain("Drop forged detail");
    expect(retryBudget.remaining).toBe(0);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("surfaces checkpoint-invalid output only through the quality error", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async () =>
      carrierResult(
        "<easy-checkpoint>missing headings</easy-checkpoint><easy-compaction-history>none</easy-compaction-history>",
      ),
    );
    __testing.setRunEasyCompactorCallForTest(run);
    const failure = summarizeInStagesV2(baseParams([markedUser("entry-a", 0)]));
    await expect(failure).rejects.toBeInstanceOf(CompactionCheckpointInvalidError);
    await expect(failure).rejects.toMatchObject({ outcome: "unsafe_to_discard" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("preserves assistant role and metadata when splitting one oversized marked message", () => {
    const message = prefixCompactionMarkerToMessage(
      {
        role: "assistant",
        content: [{ type: "text", text: `first\n${"x".repeat(2_000)}\nlast` }],
        api: "openai-responses",
        provider: "test",
        model: "compactor",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
      },
      marker("entry-assistant", 0),
    );
    const split = __testing.splitOversizedMarkedMessage(message, nonce);
    expect(split?.[0]).toMatchObject({ role: "assistant", provider: "test", model: "compactor" });
    expect(split?.[1]).toMatchObject({ role: "assistant", provider: "test", model: "compactor" });
    expect(JSON.stringify(split?.[0])).toContain("entry-assistant");
    expect(JSON.stringify(split?.[1])).toContain("entry-assistant");
  });

  it("preserves tool-result identity when splitting one oversized marked message", () => {
    const message = prefixCompactionMarkerToMessage(
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        content: [{ type: "text", text: `first\n${"x".repeat(2_000)}\nlast` }],
        isError: false,
        timestamp: 1,
      },
      marker("entry-tool", 0),
    );
    const split = __testing.splitOversizedMarkedMessage(message, nonce);
    expect(split?.[0]).toMatchObject({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "exec",
      isError: false,
    });
    expect(split?.[1]).toMatchObject({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "exec",
      isError: false,
    });
    expect(JSON.stringify(split?.[0])).toContain("entry-tool");
    expect(JSON.stringify(split?.[1])).toContain("entry-tool");
  });

  it("preserves every leading marker when splitting one oversized source message", () => {
    const messageMarker = marker("entry-message", 1);
    const stateMarker = marker("entry-state", 0);
    const message = prefixCompactionMarkerToMessage(
      prefixCompactionMarkerToMessage(
        { role: "user", content: `first\n${"x".repeat(2_000)}\nlast`, timestamp: 1 },
        messageMarker,
      ),
      stateMarker,
    );
    const split = __testing.splitOversizedMarkedMessage(message, nonce);
    expect(split).toBeDefined();
    for (const fragment of split ?? []) {
      const content = (fragment as { content?: unknown }).content;
      const markerSource =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .flatMap((part) => {
                  const text =
                    part && typeof part === "object" ? (part as { text?: unknown }).text : null;
                  return typeof text === "string" ? [text] : [];
                })
                .join("\n")
            : "";
      const ids = parseProvisionalCompactionEntryMarkers(markerSource, {
        expectedNonce: nonce,
      }).map((entry) => entry.entryId);
      expect(ids).toEqual(["entry-state", "entry-message"]);
    }
  });

  it("fails open with a cited partial marker when preserved-group generation errors", async () => {
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async () => {
      throw new Error("provider unavailable");
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const retryBudget = { remaining: 1 };
    const result = await generateCompactionReportV2({
      ...baseParams([markedUser("entry-a", 0)]),
      checkpoint: checkpoint(),
      reportRetryBudget: retryBudget,
    });
    expect(result.checkpoint).toBe(checkpoint());
    expect(result.reportStatus).toBe("valid");
    expect(result.reportFragments).toEqual([
      expect.objectContaining({
        partial: true,
        report: expect.stringContaining('{"fromEntryId":"entry-a","toEntryId":"entry-a"}'),
      }),
    ]);
    expect(retryBudget.remaining).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("retries provider overflow by reducing marker-safe message groups", async () => {
    let calls = 0;
    const run = vi.fn<typeof productionRunEasyCompactorCall>(async ({ request }) => {
      calls += 1;
      if (calls === 1) throw new SummaryRequestOverflowError("provider limit", "provider");
      return carrierResult(validResponseForEnvelope(request.userMessage, `Call ${calls}`));
    });
    __testing.setRunEasyCompactorCallForTest(run);
    const result = await summarizeInStagesV2(
      baseParams([markedUser("entry-a", 0), markedUser("entry-b", 1)]),
    );
    expect(result.checkpoint).toBe(checkpoint("Call 3"));
    expect(result.reportFragments).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("fills a missing middle fragment without discarding valid neighbouring history", () => {
    const assembled = assembleCompactionReportFragments({
      fragments: [
        {
          report: '- Earlier detail {"fromEntryId":"entry-a","toEntryId":"entry-a"}',
          coveredRange: {
            firstEntryId: "entry-a",
            lastEntryId: "entry-a",
            fromTs: 1,
            toTs: 1,
          },
          entryIds: ["entry-a"],
        },
        {
          report: '- Later detail {"fromEntryId":"entry-c","toEntryId":"entry-c"}',
          coveredRange: {
            firstEntryId: "entry-c",
            lastEntryId: "entry-c",
            fromTs: 3,
            toTs: 3,
          },
          entryIds: ["entry-c"],
        },
      ],
      orderedEntryIds: ["entry-a", "entry-b", "entry-c"],
      operationCoveredRange: {
        firstEntryId: "entry-a",
        lastEntryId: "entry-c",
        fromTs: 1,
        toTs: 3,
      },
    });

    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.omitted).toBe(true);
    expect(assembled.report).toContain("Earlier detail");
    expect(assembled.report).toContain("Later detail");
    expect(assembled.report).toContain("Semantic history is incomplete");
    expect(assembled.report).toContain('{"fromEntryId":"entry-b","toEntryId":"entry-b"}');
    expect(assembled.report.indexOf("Earlier detail")).toBeLessThan(
      assembled.report.indexOf("Semantic history is incomplete"),
    );
    expect(assembled.report.indexOf("Semantic history is incomplete")).toBeLessThan(
      assembled.report.indexOf("Later detail"),
    );
  });

  it("preserves every assembled history fragment beyond the soft target", () => {
    const orderedEntryIds = Array.from({ length: 12 }, (_, index) => `entry-${index}`);
    const operationCoveredRange = {
      firstEntryId: orderedEntryIds[0]!,
      lastEntryId: orderedEntryIds.at(-1)!,
      fromTs: 1,
      toTs: 12,
    };
    const fragments = orderedEntryIds.map((entryId, index) => ({
      report:
        `- ${`Important detail ${index}. `.repeat(500)}` +
        JSON.stringify({ fromEntryId: entryId, toEntryId: entryId }),
      coveredRange: {
        firstEntryId: entryId,
        lastEntryId: entryId,
        fromTs: index + 1,
        toTs: index + 1,
      },
      entryIds: [entryId],
    }));

    const assembled = assembleCompactionReportFragments({
      fragments: [...fragments].reverse(),
      orderedEntryIds,
      operationCoveredRange,
    });

    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.report.length).toBeGreaterThan(EASY_COMPACTION_HISTORY_TARGET_CHARS);
    expect(assembled.omitted).toBe(false);
    expect(assembled.coveredRange).toBe(operationCoveredRange);
    for (let index = 0; index < fragments.length; index += 1) {
      expect(assembled.report).toContain(`Important detail ${index}.`);
    }
    const citedIds = extractCompactionReportCitations(assembled.report).map(
      (citation) => citation.fromEntryId,
    );
    expect(citedIds).toEqual(orderedEntryIds);
  });

  it("does not become reportless when required citation items exceed the soft target", () => {
    const orderedEntryIds = Array.from(
      { length: 140 },
      (_, index) => `entry-${index}-${"x".repeat(220)}`,
    );
    const operationCoveredRange = {
      firstEntryId: orderedEntryIds[0]!,
      lastEntryId: orderedEntryIds.at(-1)!,
      fromTs: 1,
      toTs: orderedEntryIds.length,
    };
    const assembled = assembleCompactionReportFragments({
      fragments: orderedEntryIds.map((entryId, index) => ({
        report: `- Detail ${JSON.stringify({ fromEntryId: entryId, toEntryId: entryId })}`,
        coveredRange: {
          firstEntryId: entryId,
          lastEntryId: entryId,
          fromTs: index + 1,
          toTs: index + 1,
        },
        entryIds: [entryId],
      })),
      orderedEntryIds,
      operationCoveredRange,
    });

    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.omitted).toBe(false);
    expect(assembled.report.length).toBeGreaterThan(EASY_COMPACTION_HISTORY_TARGET_CHARS);
    expect(extractCompactionReportCitations(assembled.report)).toHaveLength(orderedEntryIds.length);
  });

  it("preserves full later fragments when an early fragment crosses the soft target", () => {
    const firstCitation = { fromEntryId: "entry-a", toEntryId: "entry-a" };
    const secondCitation = { fromEntryId: "entry-b", toEntryId: "entry-b" };
    const assembled = assembleCompactionReportFragments({
      fragments: [
        {
          report:
            `- ${"x".repeat(EASY_COMPACTION_HISTORY_TARGET_CHARS - 80)} ` +
            JSON.stringify(firstCitation),
          coveredRange: {
            firstEntryId: "entry-a",
            lastEntryId: "entry-a",
            fromTs: 1,
            toTs: 1,
          },
          entryIds: ["entry-a"],
        },
        {
          report: `- Later detail ${JSON.stringify(secondCitation)}`,
          coveredRange: {
            firstEntryId: "entry-b",
            lastEntryId: "entry-b",
            fromTs: 2,
            toTs: 2,
          },
          entryIds: ["entry-b"],
        },
      ],
      orderedEntryIds: ["entry-a", "entry-b"],
      operationCoveredRange: {
        firstEntryId: "entry-a",
        lastEntryId: "entry-b",
        fromTs: 1,
        toTs: 2,
      },
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.omitted).toBe(false);
    expect(assembled.report.length).toBeGreaterThan(EASY_COMPACTION_HISTORY_TARGET_CHARS);
    expect(assembled.report).toContain("Later detail");
    expect(extractCompactionReportCitations(assembled.report)).toEqual([
      firstCitation,
      secondCitation,
    ]);
  });

  it("rejects endpoint-complete fragments with an interior marker-id gap", () => {
    const assembled = assembleCompactionReportFragments({
      fragments: [
        {
          report: '- State {"fromEntryId":"entry-a","toEntryId":"entry-c"}',
          coveredRange: {
            firstEntryId: "entry-a",
            lastEntryId: "entry-c",
            fromTs: 1,
            toTs: 3,
          },
          entryIds: ["entry-a", "entry-c"],
        },
      ],
      orderedEntryIds: ["entry-a", "entry-b", "entry-c"],
      operationCoveredRange: {
        firstEntryId: "entry-a",
        lastEntryId: "entry-c",
        fromTs: 1,
        toTs: 3,
      },
    });

    expect(assembled).toEqual({ ok: false, reason: "fragment_entry_ids_invalid" });
  });

  it("rejects a non-contiguous fragment even when another fragment fills its marker gap", () => {
    const range = {
      firstEntryId: "entry-a",
      lastEntryId: "entry-c",
      fromTs: 1,
      toTs: 3,
    };
    const assembled = assembleCompactionReportFragments({
      fragments: [
        {
          report: '- Outer {"fromEntryId":"entry-a","toEntryId":"entry-c"}',
          coveredRange: range,
          entryIds: ["entry-a", "entry-c"],
        },
        {
          report: '- Middle {"fromEntryId":"entry-b","toEntryId":"entry-b"}',
          coveredRange: {
            firstEntryId: "entry-b",
            lastEntryId: "entry-b",
            fromTs: 2,
            toTs: 2,
          },
          entryIds: ["entry-b"],
        },
      ],
      orderedEntryIds: ["entry-a", "entry-b", "entry-c"],
      operationCoveredRange: range,
    });
    expect(assembled).toEqual({ ok: false, reason: "fragment_entry_ids_invalid" });
  });

  it("keeps generation order for duplicated multi-marker oversized ranges", () => {
    const range = {
      firstEntryId: "entry-state",
      lastEntryId: "entry-message",
      fromTs: 1,
      toTs: 2,
    };
    const assembled = assembleCompactionReportFragments({
      fragments: [
        {
          report: '- First half {"fromEntryId":"entry-state","toEntryId":"entry-message"}',
          coveredRange: range,
          entryIds: ["entry-state", "entry-message"],
        },
        {
          report: '- Second half {"fromEntryId":"entry-state","toEntryId":"entry-message"}',
          coveredRange: range,
          entryIds: ["entry-state", "entry-message"],
        },
      ],
      orderedEntryIds: ["entry-state", "entry-message"],
      operationCoveredRange: range,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.report.indexOf("First half")).toBeLessThan(
      assembled.report.indexOf("Second half"),
    );
  });
});
