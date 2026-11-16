import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info: logged.info, warn: vi.fn(), debug: vi.fn() }),
}));

import { __testing, NEEDS_OK_SKIPPED_EVENT, noteNeedsOk } from "./consent-held.js";

// Frank, 2026-11-16: a model allowed on an account never allowed for its kind is skipped by every automatic choice,
// and the skip is logged once per boot for each kind and model, with the reason.
describe("the line for a row held for the operator's OK", () => {
  beforeEach(() => {
    __testing.reset();
    logged.info.mockClear();
  });

  it("logs once per kind and model, with the reason, however often a chooser meets it", () => {
    noteNeedsOk("image-generation", "xai/grok-imagine-image-2.0");
    noteNeedsOk("image-generation", "xai/grok-imagine-image-2.0");
    noteNeedsOk("judgement", "xai/grok-imagine-image-2.0");
    expect(logged.info.mock.calls.map(([line]) => line)).toEqual([
      `evt=${NEEDS_OK_SKIPPED_EVENT} kind=image-generation model=xai/grok-imagine-image-2.0 reason="account not allowed for image-generation"`,
      `evt=${NEEDS_OK_SKIPPED_EVENT} kind=judgement model=xai/grok-imagine-image-2.0 reason="account not allowed for judgement"`,
    ]);
  });
});
