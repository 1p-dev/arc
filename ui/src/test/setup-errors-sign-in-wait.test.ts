import { describe, expect, it } from "vitest";
import { getErrorInfo } from "@/components/setup/setupErrors";
import { PlayerOneAuthHttpError } from "@/gateway/playerOneAuthApi";

function refused(body: unknown): PlayerOneAuthHttpError {
  return new PlayerOneAuthHttpError(429, "Too Many Requests", body, "Too many sign-in attempts");
}

describe("a refused sign-in says how long to wait", () => {
  it("names the minutes the runtime gave", () => {
    const info = getErrorInfo(refused({ error: "Too many sign-in attempts", retryAfterSeconds: 900 }));
    expect(info.title).toBe("Too many attempts");
    expect(info.description).toBe("You've tried to sign in too many times. Wait 15 minutes and try again.");
  });

  it("rounds part of a minute up, and says a minute when that is all", () => {
    expect(getErrorInfo(refused({ retryAfterSeconds: 61 })).description).toContain("Wait 2 minutes");
    expect(getErrorInfo(refused({ retryAfterSeconds: 60 })).description).toContain("Wait a minute");
    expect(getErrorInfo(refused({ retryAfterSeconds: 5 })).description).toContain("Wait a minute");
  });

  it("does not promise a minute when the runtime gave no wait", () => {
    expect(getErrorInfo(refused(null)).description).toBe(
      "You've tried to sign in too many times. Wait a few minutes and try again.",
    );
    expect(getErrorInfo(refused({ retryAfterSeconds: "soon" })).description).toContain("Wait a few minutes");
  });
});
