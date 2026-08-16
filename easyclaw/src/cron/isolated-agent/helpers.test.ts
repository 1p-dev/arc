import { describe, expect, it } from "vitest";
import {
  CRON_QUIET_RUN_NOTICE,
  buildCronJobLabel,
  buildQuietCronDeliveryText,
  buildQuietCronRunNotice,
  isSentryOnlyResponse,
  pickLastDeliverablePayload,
  pickLastNonEmptyTextFromPayloads,
  pickSummaryFromPayloads,
} from "./helpers.js";

describe("buildCronJobLabel", () => {
  it("pairs the name with a short id", () => {
    expect(
      buildCronJobLabel({ id: "1667be77-ab90-4b21-854f-cad3e2ad0aff", name: "Morning briefing" }),
    ).toBe("Morning briefing, job 1667be77");
  });

  it("keeps schedules that share a name distinguishable", () => {
    const a = buildCronJobLabel({
      id: "29149f15-3dfa-4a1e-9e2b-000000000001",
      name: "PC shutdown safety-net",
    });
    const b = buildCronJobLabel({
      id: "9af1990d-e42c-4d3a-8f11-000000000002",
      name: "PC shutdown safety-net",
    });
    expect(a).not.toBe(b);
  });

  it("falls back to the id alone when the job has no name", () => {
    expect(buildCronJobLabel({ id: "1667be77-ab90-4b21-854f-cad3e2ad0aff" })).toBe("job 1667be77");
    expect(buildCronJobLabel({ id: "1667be77-ab90-4b21-854f-cad3e2ad0aff", name: "   " })).toBe(
      "job 1667be77",
    );
  });
});

describe("buildQuietCronRunNotice", () => {
  it("names the schedule in brackets", () => {
    expect(buildQuietCronRunNotice("Morning briefing, job 1667be77")).toBe(
      "Nothing to report. (Morning briefing, job 1667be77)",
    );
  });

  it("stays bare when there is no label", () => {
    expect(buildQuietCronRunNotice()).toBe(CRON_QUIET_RUN_NOTICE);
    expect(buildQuietCronRunNotice("  ")).toBe(CRON_QUIET_RUN_NOTICE);
  });
});

describe("buildQuietCronDeliveryText", () => {
  it("labels the fallback notice with the schedule", () => {
    expect(
      buildQuietCronDeliveryText([{ text: "SENTRY_OK" }], "Morning briefing, job 1667be77"),
    ).toBe("Nothing to report. (Morning briefing, job 1667be77)");
  });

  it("leaves the agent's own narration unlabelled", () => {
    expect(
      buildQuietCronDeliveryText(
        [{ text: "Queue is empty. SENTRY_OK" }],
        "Morning briefing, job 1667be77",
      ),
    ).toBe("Queue is empty.");
  });

  it("falls back to the notice when the agent sent the ack token only", () => {
    expect(buildQuietCronDeliveryText([{ text: "SENTRY_OK" }])).toBe(CRON_QUIET_RUN_NOTICE);
  });

  it("accepts the legacy token", () => {
    expect(buildQuietCronDeliveryText([{ text: "HEARTBEAT_OK" }])).toBe(CRON_QUIET_RUN_NOTICE);
  });

  it("falls back to the notice when there is no payload at all", () => {
    expect(buildQuietCronDeliveryText([])).toBe(CRON_QUIET_RUN_NOTICE);
  });

  it("keeps the narration the agent wrote around the token", () => {
    expect(buildQuietCronDeliveryText([{ text: "Queue is empty. SENTRY_OK" }])).toBe(
      "Queue is empty.",
    );
  });

  it("joins narration from multiple payloads and drops the bare ack", () => {
    expect(
      buildQuietCronDeliveryText([
        { text: "Checked inbox." },
        { text: "Checked calendar." },
        { text: "HEARTBEAT_OK" },
      ]),
    ).toBe("Checked inbox.\n\nChecked calendar.");
  });

  it("skips error payloads and repeated text", () => {
    expect(
      buildQuietCronDeliveryText([
        { text: "All quiet." },
        { text: "All quiet." },
        { text: "tool blew up", isError: true },
        { text: "SENTRY_OK" },
      ]),
    ).toBe("All quiet.");
  });

  it("never leaves the ack token or its markup debris in the delivered text", () => {
    const text = buildQuietCronDeliveryText([{ text: "**SENTRY_OK**" }, { text: "SENTRY_OK." }]);
    expect(text).toBe(CRON_QUIET_RUN_NOTICE);
    expect(text).not.toContain("SENTRY_OK");
  });

  it("keeps narration written in a non-Latin script", () => {
    expect(buildQuietCronDeliveryText([{ text: "队列为空。SENTRY_OK" }])).toBe("队列为空。");
  });
});

describe("pickSummaryFromPayloads", () => {
  it("picks real text over error payload", () => {
    const payloads = [
      { text: "Here is your summary" },
      { text: "Tool error: rate limited", isError: true },
    ];
    expect(pickSummaryFromPayloads(payloads)).toBe("Here is your summary");
  });

  it("falls back to error payload when no real text exists", () => {
    const payloads = [{ text: "Tool error: rate limited", isError: true }];
    expect(pickSummaryFromPayloads(payloads)).toBe("Tool error: rate limited");
  });

  it("returns undefined for empty payloads", () => {
    expect(pickSummaryFromPayloads([])).toBeUndefined();
  });

  it("treats isError: undefined as non-error", () => {
    const payloads = [
      { text: "normal text", isError: undefined },
      { text: "error text", isError: true },
    ];
    expect(pickSummaryFromPayloads(payloads)).toBe("normal text");
  });
});

describe("pickLastNonEmptyTextFromPayloads", () => {
  it("picks real text over error payload", () => {
    const payloads = [{ text: "Real output" }, { text: "Service error", isError: true }];
    expect(pickLastNonEmptyTextFromPayloads(payloads)).toBe("Real output");
  });

  it("falls back to error payload when no real text exists", () => {
    const payloads = [{ text: "Service error", isError: true }];
    expect(pickLastNonEmptyTextFromPayloads(payloads)).toBe("Service error");
  });

  it("returns undefined for empty payloads", () => {
    expect(pickLastNonEmptyTextFromPayloads([])).toBeUndefined();
  });

  it("treats isError: undefined as non-error", () => {
    const payloads = [
      { text: "good", isError: undefined },
      { text: "bad", isError: true },
    ];
    expect(pickLastNonEmptyTextFromPayloads(payloads)).toBe("good");
  });
});

describe("pickLastDeliverablePayload", () => {
  it("picks real payload over error payload", () => {
    const real = { text: "Delivered content" };
    const error = { text: "Error warning", isError: true as const };
    expect(pickLastDeliverablePayload([real, error])).toBe(real);
  });

  it("falls back to error payload when no real payload exists", () => {
    const error = { text: "Error warning", isError: true as const };
    expect(pickLastDeliverablePayload([error])).toBe(error);
  });

  it("returns undefined for empty payloads", () => {
    expect(pickLastDeliverablePayload([])).toBeUndefined();
  });

  it("picks media payload over error text payload", () => {
    const media = { mediaUrl: "https://example.com/img.png" };
    const error = { text: "Error warning", isError: true as const };
    expect(pickLastDeliverablePayload([media, error])).toBe(media);
  });

  it("treats isError: undefined as non-error", () => {
    const normal = { text: "ok", isError: undefined };
    const error = { text: "bad", isError: true as const };
    expect(pickLastDeliverablePayload([normal, error])).toBe(normal);
  });
});

describe("isSentryOnlyResponse", () => {
  const ACK_MAX = 300;

  it("returns true for empty payloads", () => {
    expect(isSentryOnlyResponse([], ACK_MAX)).toBe(true);
  });

  it("returns true for a single HEARTBEAT_OK payload", () => {
    expect(isSentryOnlyResponse([{ text: "HEARTBEAT_OK" }], ACK_MAX)).toBe(true);
  });

  it("returns false for a single non-heartbeat payload", () => {
    expect(isSentryOnlyResponse([{ text: "Something important happened" }], ACK_MAX)).toBe(false);
  });

  it("returns true when multiple payloads include narration followed by HEARTBEAT_OK", () => {
    // Agent narrates its work then signals nothing needs attention.
    expect(
      isSentryOnlyResponse(
        [
          { text: "It's 12:49 AM — quiet hours. Let me run the checks quickly." },
          { text: "Emails: Just 2 calendar invites. Not urgent." },
          { text: "HEARTBEAT_OK" },
        ],
        ACK_MAX,
      ),
    ).toBe(true);
  });

  it("returns false when media is present even with HEARTBEAT_OK text", () => {
    expect(
      isSentryOnlyResponse(
        [{ text: "HEARTBEAT_OK", mediaUrl: "https://example.com/img.png" }],
        ACK_MAX,
      ),
    ).toBe(false);
  });

  it("returns false when media is in a different payload than HEARTBEAT_OK", () => {
    expect(
      isSentryOnlyResponse(
        [
          { text: "HEARTBEAT_OK" },
          { text: "Here's an image", mediaUrl: "https://example.com/img.png" },
        ],
        ACK_MAX,
      ),
    ).toBe(false);
  });

  it("returns false when no payload contains HEARTBEAT_OK", () => {
    expect(
      isSentryOnlyResponse(
        [{ text: "Checked emails — found 3 urgent messages from your manager." }],
        ACK_MAX,
      ),
    ).toBe(false);
  });
});
