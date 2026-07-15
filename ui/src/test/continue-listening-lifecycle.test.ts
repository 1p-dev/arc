import { describe, expect, it } from "vitest";

import {
  getContinueListeningPostSendAction,
  getContinueListeningReplyAction,
} from "@/lib/continue-listening-lifecycle";

describe("Continue Listening lifecycle", () => {
  it("starts again only from an active recorder waiting for a reply", () => {
    expect(getContinueListeningReplyAction({
      enabled: true,
      sessionActive: true,
      recorderPhase: "waiting",
    })).toBe("start");
  });

  it("defers a reply that finishes before audio submission completes", () => {
    expect(getContinueListeningReplyAction({
      enabled: true,
      sessionActive: true,
      recorderPhase: "sending",
    })).toBe("defer");
  });

  it("does not reopen an idle composer from a persisted preference", () => {
    expect(getContinueListeningReplyAction({
      enabled: true,
      sessionActive: false,
      recorderPhase: "idle",
    })).toBe("ignore");
    expect(getContinueListeningReplyAction({
      enabled: true,
      sessionActive: true,
      recorderPhase: "idle",
    })).toBe("ignore");
  });

  it("ignores replies after the mode has been switched off", () => {
    expect(getContinueListeningReplyAction({
      enabled: false,
      sessionActive: true,
      recorderPhase: "waiting",
    })).toBe("ignore");
  });

  it("keeps the recorder waiting after a clip was submitted", () => {
    expect(getContinueListeningPostSendAction({
      enabled: true,
      sessionActive: true,
      submitted: true,
    })).toBe("wait");
  });

  it("restarts after a failed or empty submission without waiting forever", () => {
    expect(getContinueListeningPostSendAction({
      enabled: true,
      sessionActive: true,
      submitted: false,
    })).toBe("restart");
  });

  it("closes after submission when the recorder mode was exited", () => {
    expect(getContinueListeningPostSendAction({
      enabled: false,
      sessionActive: false,
      submitted: true,
    })).toBe("close");
  });
});
