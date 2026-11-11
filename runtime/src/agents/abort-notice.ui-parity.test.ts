// The chat draws an interrupted response's line from the marker the runtime
// writes with the row (abort-notice.ts), from its own copy of the reasons, the
// two field names and the closer's rollup key (ui/src/lib/abort-notice.ts).
// Before the marker was read, the chat parsed the notice's text, so the
// instruction the closer gives the model reached the operator word for word.
// This pin runs the UI over everything the runtime can write. The UI module is
// loaded by a computed path so the runtime's type-check never follows it out of
// the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ABORT_NOTICE_REASONS,
  buildAbortNoticeSystemMeta,
  INTERRUPTED_TURN_REASONS,
  INTERRUPTED_TURN_ROLLUP_KEY,
} from "./abort-notice.js";
import { ABORT_REASONS } from "./abort-reason.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "abort-notice.ts");

type UiModule = {
  readAbortNotice: (row: {
    system?: { rollupKey?: string; data?: Record<string, unknown> };
    text: string;
    createdAt?: Date;
  }) => { line: string; at?: Date; noticed: boolean };
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

const ROW_WRITTEN_AT = new Date(Date.UTC(2026, 10, 11, 14, 10, 0));

describe("the chat has a line for every reason an abort notice can carry", () => {
  it.each(ABORT_NOTICE_REASONS.filter((reason) => reason !== "unknown"))("%s", (reason) => {
    const { line } = ui.readAbortNotice({
      system: buildAbortNoticeSystemMeta({ reason, severity: "info" }),
      text: "",
    });
    expect(line).toMatch(/^Response interrupted: \S/);
  });

  it("says only that the response was interrupted when the reason is unknown", () => {
    const { line } = ui.readAbortNotice({
      system: buildAbortNoticeSystemMeta({ reason: "unknown", severity: "info" }),
      text: "",
    });
    expect(line).toBe("Response interrupted");
  });
});

describe("the chat reads the time the way the runtime writes it", () => {
  it("shows the recorded time of the interruption, not the row's", () => {
    const interruptedAt = Date.UTC(2026, 10, 11, 14, 3, 22);
    const notice = ui.readAbortNotice({
      system: buildAbortNoticeSystemMeta({ reason: "gateway_restart", severity: "warn", interruptedAt }),
      text: "",
      createdAt: ROW_WRITTEN_AT,
    });
    expect(notice.at?.getTime()).toBe(interruptedAt);
    expect(notice.noticed).toBe(false);
  });

  it.each(INTERRUPTED_TURN_REASONS)("a %s closer with no recorded time gives the row's time as noticed", (reason) => {
    const notice = ui.readAbortNotice({
      system: buildAbortNoticeSystemMeta({ reason, severity: "warn" }),
      text: "",
      createdAt: ROW_WRITTEN_AT,
    });
    expect(notice).toMatchObject({ at: ROW_WRITTEN_AT, noticed: true });
  });

  it.each(ABORT_REASONS)("a %s notice is written as the response stops, so its row's time is the time", (reason) => {
    const notice = ui.readAbortNotice({
      system: buildAbortNoticeSystemMeta({ reason, severity: "info" }),
      text: "",
      createdAt: ROW_WRITTEN_AT,
    });
    expect(notice).toMatchObject({ at: ROW_WRITTEN_AT, noticed: false });
  });
});

describe("a closer written before the marker existed", () => {
  it("is recognized by its rollup key and reads as a run that ended", () => {
    const stored = { type: "abort", severity: "warn", rollupKey: INTERRUPTED_TURN_ROLLUP_KEY };
    const current = buildAbortNoticeSystemMeta({ reason: "run_ended", severity: "warn" });
    const text = "[Response interrupted: prose for the model. It has an instruction in it.]";
    expect(ui.readAbortNotice({ system: stored, text }).line).toBe(ui.readAbortNotice({ system: current, text }).line);
  });
});
