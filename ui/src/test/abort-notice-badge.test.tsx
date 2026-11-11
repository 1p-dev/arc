import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SystemNoticeCard, parseSystemEventCard } from "@/components/assistant-ui/thread/cards";
import { formatClockTime } from "@/components/assistant-ui/thread/utils";

// The closer as the runtime writes it for the model (runtime
// pi-embedded-runner/run/interrupted-turn.ts), and as it wrote it before the
// row carried a reason. Both are in transcripts.
const CLOSER_TEXT =
  "[Response interrupted at 2:03:22pm 11/Nov/2026 UTC: the gateway restarted before the previous run replied. " +
  "The user message above may not have been acted on. " +
  "Check whether its request was completed, and finish anything still outstanding.]";
const OLD_CLOSER_TEXT =
  "[Response interrupted: the previous run ended before a reply was produced " +
  "(for example, the gateway restarted). The user message above may not have " +
  "been acted on -- check whether its request was completed and finish " +
  "anything still outstanding.]";

const CUT_OFF_AT = Date.UTC(2026, 10, 11, 14, 3, 22);
const ROW_WRITTEN_AT = new Date(Date.UTC(2026, 10, 11, 14, 10, 0));

function abortRow(
  system: { rollupKey?: string; data?: Record<string, unknown> },
  text: string,
  createdAt?: Date,
) {
  return render(
    <SystemNoticeCard system={{ type: "abort", severity: "warn", ...system }} text={text} createdAt={createdAt} />,
  );
}

describe("the badge for an interrupted turn shows the short line and never the model's instruction", () => {
  it.each([
    {
      name: "a restart the transcript recorded",
      system: { rollupKey: "interrupted-turn", data: { reason: "gateway_restart", interruptedAt: CUT_OFF_AT } },
      text: CLOSER_TEXT,
      line: "Response interrupted: the runtime restarted before a reply",
    },
    {
      name: "a run that ended with no cause recorded",
      system: { rollupKey: "interrupted-turn", data: { reason: "run_ended" } },
      text: CLOSER_TEXT,
      line: "Response interrupted: the run ended before a reply",
    },
    {
      name: "a closer an older build stored, known only by its rollup key",
      system: { rollupKey: "interrupted-turn" },
      text: OLD_CLOSER_TEXT,
      line: "Response interrupted: the run ended before a reply",
    },
  ])("$name", ({ system, text, line }) => {
    abortRow(system, text, ROW_WRITTEN_AT);

    const badge = screen.getByRole("status");
    expect(badge.querySelector(".notice-text")?.textContent).toBe(line);
    expect(badge).not.toHaveTextContent(/user message above|outstanding|acted on/);
    expect(badge.textContent).not.toMatch(/--|—/);
  });

  it.each([
    ["today's closer", CLOSER_TEXT],
    ["an older build's closer", OLD_CLOSER_TEXT],
  ])("holds for %s when the row reaches the chat as text alone", (_name, text) => {
    render(<>{parseSystemEventCard(text)}</>);

    expect(screen.getByRole("status").textContent).toBe("Response interrupted");
  });
});

describe("each abort reason renders its short line", () => {
  it.each([
    ["user_stop", "Response interrupted: you stopped it"],
    ["stop_command", "Response interrupted: stopped by command"],
    ["manager_stop", "Response interrupted: stopped by the session that manages it"],
    ["superseded", "Response interrupted: replaced by a newer message"],
    ["request_timeout", "Response interrupted: it timed out"],
    ["candidate_timeout", "Response interrupted: a fallback model timed out"],
    ["sessions_yield", "Response interrupted: paused to handle another task"],
    ["compaction_timeout", "Response interrupted: timed out while compacting the conversation"],
    ["connection_lost", "Response interrupted: the connection dropped"],
    ["disk_safeguard", "Response interrupted: stopped by the low-disk safeguard"],
    ["engram_safety", "Response interrupted: stopped by the Engram safety circuit"],
    ["voice_call_ended", "Response interrupted: the voice call ended before it was ready"],
    ["unknown", "Response interrupted"],
    // A reason a newer runtime added: no words for it, and never the raw name.
    ["a_reason_from_the_future", "Response interrupted"],
  ])("%s", (reason, line) => {
    // The text a Stop writes is for the model too; the line comes from the reason.
    abortRow({ data: { reason } }, "[Response interrupted: Stopped by command.]");

    expect(screen.getByRole("status").textContent).toBe(line);
  });

  it.each([
    ["[Response interrupted by user]", "Response interrupted: you stopped it"],
    ["[Response interrupted: Stopped by command.]", "Response interrupted: stopped by command"],
    ["[Response interrupted: The connection dropped.]", "Response interrupted: the connection dropped"],
  ])("reads a row with no reason from its one-sentence text: %s", (text, line) => {
    abortRow({}, text);

    expect(screen.getByRole("status").textContent).toBe(line);
  });
});

describe("the time shows", () => {
  it("is the recorded time of the interruption, not the later time the row was written", () => {
    abortRow({ data: { reason: "gateway_restart", interruptedAt: CUT_OFF_AT } }, CLOSER_TEXT, ROW_WRITTEN_AT);

    const time = screen.getByRole("status").querySelector("time");
    expect(time).toHaveAttribute("datetime", new Date(CUT_OFF_AT).toISOString());
    expect(time?.textContent).toBe(formatClockTime(new Date(CUT_OFF_AT)));
  });

  it("says noticed when only the time the closer was written is known", () => {
    abortRow({ data: { reason: "run_ended" } }, CLOSER_TEXT, ROW_WRITTEN_AT);

    const time = screen.getByRole("status").querySelector("time");
    expect(time).toHaveAttribute("datetime", ROW_WRITTEN_AT.toISOString());
    expect(time?.textContent).toBe(`noticed ${formatClockTime(ROW_WRITTEN_AT)}`);
  });

  it("is the row's own time for a stop, which is written as the response stops", () => {
    abortRow({ data: { reason: "user_stop" } }, "[Response interrupted by user]", ROW_WRITTEN_AT);

    const time = screen.getByRole("status").querySelector("time");
    expect(time).toHaveAttribute("datetime", ROW_WRITTEN_AT.toISOString());
    expect(time?.textContent).toBe(formatClockTime(ROW_WRITTEN_AT));
  });

  it("is a clock time that never reads as relative, so the live region is not announced again as it ages", () => {
    const now = new Date(2026, 10, 11, 14, 10, 0);

    expect(formatClockTime(new Date(2026, 10, 11, 14, 9, 30), now)).toMatch(/\d{1,2}:09/);
    expect(formatClockTime(new Date(2026, 10, 10, 9, 5, 0), now)).toMatch(/\d{1,2}:05.*\(.*10.*\)/);
  });

  it("is left out when the row has no time at all", () => {
    render(<>{parseSystemEventCard("[Response interrupted by user]")}</>);

    expect(screen.getByRole("status").querySelector("time")).toBeNull();
  });
});
