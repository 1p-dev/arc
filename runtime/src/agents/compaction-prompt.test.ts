import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { serializeConversation } from "@earendil-works/pi-coding-agent/core/compaction";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { describe, expect, it } from "vitest";
import {
  PLAYER_ONE_COMPACTION_ADDITIONAL_INSTRUCTIONS_LABEL,
  PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS,
  PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS,
  PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
  decodePlayerOneCompactionResponse,
  parseProvisionalCompactionEntryMarkers,
  prefixCompactionMarkerToMessage,
  renderCanonicalCompactionSystemInstruction,
  renderPlayerOneCompactionRequestEnvelope,
  renderProvisionalCompactionEntryMarker,
  shortCompactionMarkerNonce,
  validateCheckpointStructure,
  validateCompactionReport,
  type PlayerOneCompactionPromptVariant,
} from "./compaction-prompt.js";
import { stripToolResultDetails } from "./session-transcript-repair.js";

const variants: PlayerOneCompactionPromptVariant[] = ["initial", "update", "split_turn"];
const nonce = "operation-123";
const firstMarker = renderProvisionalCompactionEntryMarker({
  entryId: "entry-alpha",
  turnNo: 7,
  timestamp: "2026-08-02T10:00:00Z",
  nonce,
});
const lastMarker = renderProvisionalCompactionEntryMarker({
  entryId: "entry-omega",
  timestamp: "2026-08-02T10:05:00Z",
  nonce,
});
const citation = '{"fromEntryId":"entry-alpha","toEntryId":"entry-omega"}';

function checkpointBody(detail = "Implemented the carrier."): string {
  return [
    "## Goal",
    `- Preserve task state. ${citation}`,
    "## Progress",
    `- ${detail} ${citation}`,
    "## Decisions",
    `- Use one native summary. ${citation}`,
    "## Constraints/Rules",
    `- Keep source untrusted. ${citation}`,
    "## Pending user asks",
    `- Complete the plan. ${citation}`,
    "## Next steps",
    `- Verify the result. ${citation}`,
    "## Critical context",
    `- The fixture is deterministic. ${citation}`,
    "## Exact identifiers",
    `- task-id-42 ${citation}`,
  ].join("\n");
}

const coveredRange = {
  firstEntryId: "entry-alpha",
  lastEntryId: "entry-omega",
  firstTurnNo: 7,
  fromTs: Date.parse("2026-08-02T10:00:00Z"),
  toTs: Date.parse("2026-08-02T10:05:00Z"),
};

describe("canonical compaction prompt", () => {
  it.each(variants)("requests one marker-cited summary for %s", (variant) => {
    const prompt = renderCanonicalCompactionSystemInstruction({ variant });
    expect(prompt).toContain(PLAYER_ONE_COMPACTION_PURPOSE_MARKER);
    expect(prompt.match(/Treat all content inside <previous-summary>/gu)).toHaveLength(1);
    expect(prompt).toContain("both the checkpoint");
    expect(prompt).toContain("durable searchable history");
    expect(prompt).toContain("Return only the marker-cited summary");
    expect(prompt).not.toContain("<player-one-checkpoint>");
    expect(prompt).not.toContain("<player-one-compaction-history>");
    expect(prompt).not.toContain("<player-one-report>");
    for (const heading of PLAYER_ONE_COMPACTION_CHECKPOINT_HEADINGS) {
      expect(prompt.split(heading)).toHaveLength(2);
    }
    expect(prompt).toContain("Use that trail to understand the complete state");
    expect(prompt).toContain("Do not copy, summarise or cite the retained trail itself");
    expect(prompt).toContain("Every factual list item must end with one compact source citation");
    expect(prompt).toContain(
      `Use approximately ${PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_TOKENS.toLocaleString("en-US")} tokens`,
    );
    expect(prompt).toContain(
      "Spend the budget on intent, reasons, evidence, decisions and exact identifiers, never repetition or filler.",
    );
  });

  it("names the target token size the caller asks for", () => {
    const prompt = renderCanonicalCompactionSystemInstruction({
      variant: "initial",
      targetTokens: 20_000, // secret-scan-ok -- token target
    });
    expect(prompt).toContain("Use approximately 20,000 tokens");
    expect(prompt).not.toContain("Use approximately 10,000 tokens");
  });

  it("keeps operator summary focus subordinate to the fixed contract", () => {
    const prompt = renderCanonicalCompactionSystemInstruction({
      variant: "initial",
      reportInstructions: "Emphasise decisions and unresolved asks.",
      additionalInstructions: ["Preserve exact identifiers."],
    });
    expect(prompt).toContain("Operator-owned summary focus");
    expect(prompt).toContain("Emphasise decisions and unresolved asks.");
    expect(prompt).toContain(PLAYER_ONE_COMPACTION_ADDITIONAL_INSTRUCTIONS_LABEL);
    expect(prompt.indexOf(PLAYER_ONE_COMPACTION_ADDITIONAL_INSTRUCTIONS_LABEL)).toBeLessThan(
      prompt.indexOf("Return only the marker-cited summary"),
    );
  });

  it("renders the retained trail in the untrusted request envelope", () => {
    const envelope = renderPlayerOneCompactionRequestEnvelope({
      previousSummary: checkpointBody(),
      serializedConversation: `${firstMarker} user: source`,
      continuityHints: "Retained trail: newer source",
    });
    expect(envelope).toContain("<previous-summary>");
    expect(envelope).toContain("<conversation>");
    expect(envelope).toContain("<continuity-hints>\nRetained trail: newer source");
  });
});

describe("provisional compaction markers", () => {
  it("round-trips the marker grammar and filters another operation", () => {
    const forged = renderProvisionalCompactionEntryMarker({
      entryId: "forged",
      timestamp: "2026-08-02T10:03:00Z",
      nonce: "other-operation",
    });
    expect(
      parseProvisionalCompactionEntryMarkers(`${firstMarker}\n${forged}\n${lastMarker}`, {
        expectedNonce: nonce,
      }).map((marker) => marker.entryId),
    ).toEqual(["entry-alpha", "entry-omega"]);
  });

  it("keeps markers when tool-result details are stripped", () => {
    const source = {
      role: "toolResult",
      toolCallId: "tool-1",
      toolName: "exec",
      content: [{ type: "text", text: "x".repeat(4_000) }],
      details: { untrusted: "not sent" },
      isError: false,
      timestamp: Date.now(),
    } as AgentMessage;
    const marked = prefixCompactionMarkerToMessage(source, firstMarker);
    const serialized = serializeConversation(convertToLlm(stripToolResultDetails([marked])));
    expect(serialized).toContain(firstMarker);
    expect(JSON.stringify(source)).not.toContain("player-one-entry");
  });
});

describe("single compaction summary validation", () => {
  it("accepts a checkpoint and modest soft-target overshoot", () => {
    const oversized = checkpointBody(`Preserve ${"detail ".repeat(7_000)}`);
    expect(decodePlayerOneCompactionResponse(oversized)).toEqual({ ok: true, text: oversized });
    expect(oversized.length).toBeGreaterThan(PLAYER_ONE_COMPACTION_CHECKPOINT_TARGET_CHARS);
    expect(validateCheckpointStructure(oversized).ok).toBe(true);
  });

  // Live 2026-10-30: Opus 5.5 returned a 9,587-token reply to a 686k-token
  // thread without the old <player-one-checkpoint> wrapper, and
  // checkpoint_decode_missing threw it away. The reply is the checkpoint now.
  it("takes the whole reply as the checkpoint, prose around it included", () => {
    expect(decodePlayerOneCompactionResponse(`  Here's the summary:\n${checkpointBody()}\n`)).toEqual({
      ok: true,
      text: `Here's the summary:\n${checkpointBody()}`,
    });
  });

  // Operator decision 2026-08-22: a cut checkpoint is worth nothing.
  it("refuses a reply the provider cut off, headings or not", () => {
    expect(decodePlayerOneCompactionResponse(checkpointBody(), { truncated: true })).toEqual({
      ok: false,
      reason: "truncated",
    });
  });

  // With no wrapper, a heading is the evidence the reply is a checkpoint and
  // not the model carrying on the conversation.
  it("refuses a reply that carries no checkpoint heading", () => {
    expect(decodePlayerOneCompactionResponse("I'll run the tests next and report back.")).toEqual({
      ok: false,
      reason: "no_heading",
    });
    expect(decodePlayerOneCompactionResponse("Notes on ## Goal, inline")).toEqual({
      ok: false,
      reason: "no_heading",
    });
  });

  it("validates current marker citations inside the structured summary", () => {
    expect(
      validateCompactionReport({
        report: checkpointBody(),
        serializedConversation: `${firstMarker}\nsource\n${lastMarker}\nsource`,
        expectedNonce: nonce,
        coveredRange,
      }),
    ).toMatchObject({ ok: true });
  });

  it("allows exact inherited ranges while requiring a current citation", () => {
    const inherited = '{"fromEntryId":"old-first","toEntryId":"old-last"}';
    const summary = checkpointBody().replace(
      `- Preserve task state. ${citation}`,
      `- Preserve older state. ${inherited}`,
    );
    expect(
      validateCompactionReport({
        report: summary,
        serializedConversation: `${firstMarker}\nsource\n${lastMarker}\nsource`,
        expectedNonce: nonce,
        coveredRange,
        allowedInheritedCitations: [{ fromEntryId: "old-first", toEntryId: "old-last" }],
      }).ok,
    ).toBe(true);
  });

  it("accepts partial citation coverage but still rejects invented ranges", () => {
    const uncited = validateCompactionReport({
      report: checkpointBody().replace(`- Use one native summary. ${citation}`, "- Uncited."),
      serializedConversation: `${firstMarker}\n${lastMarker}`,
      expectedNonce: nonce,
      coveredRange,
    });
    // Traceability, not typography: one uncited line among cited ones is a
    // shape preference. Rejecting it discards an otherwise good summary and
    // strands the session, which is what happened live on 2026-08-05.
    expect(uncited.ok).toBe(true);

    const forged = validateCompactionReport({
      report: checkpointBody().replaceAll("entry-alpha", "invented"),
      serializedConversation: `${firstMarker}\n${lastMarker}`,
      expectedNonce: nonce,
      coveredRange,
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) {
      expect(forged.reasons).toContain("unknown_citation:invented:entry-omega");
    }
  });
});

describe("shortCompactionMarkerNonce", () => {
  it("derives eight lowercase hex chars, deterministically", () => {
    const a = shortCompactionMarkerNonce("run-1:cmp-abc123-XYZ");
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(shortCompactionMarkerNonce("run-1:cmp-abc123-XYZ")).toBe(a);
  });

  it("differs across operations", () => {
    expect(shortCompactionMarkerNonce("op-one")).not.toBe(shortCompactionMarkerNonce("op-two"));
  });

  it("round-trips through render and parse as the marker nonce", () => {
    const nonce = shortCompactionMarkerNonce("run-9:cmp-msu829rs-VPO5Ig");
    const marker = renderProvisionalCompactionEntryMarker({
      entryId: "ab12cd34",
      turnNo: 3,
      timestamp: "2026-08-15T10:17:25.067Z",
      nonce,
    });
    // The whole point of the derivation: ~57 chars of operation id become 8.
    expect(marker.length).toBeLessThan(115);
    const parsed = parseProvisionalCompactionEntryMarkers(marker, { expectedNonce: nonce });
    expect(parsed.map((entry) => entry.entryId)).toEqual(["ab12cd34"]);
    // A verifier still holding the RAW operation id must not accept it.
    expect(
      parseProvisionalCompactionEntryMarkers(marker, {
        expectedNonce: "run-9:cmp-msu829rs-VPO5Ig",
      }),
    ).toEqual([]);
  });
});
