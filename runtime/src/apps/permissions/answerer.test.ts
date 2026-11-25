import { describe, expect, it } from "vitest";
import { ARC_APP_SOURCE_CHANNEL, appAnswerer } from "./index.js";

const app = {
  source: "arc" as const,
  name: "arc-live",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
};

describe("who answered when an app answers an operator request", () => {
  it("is the operator from that app: its channel, its key and its title, from the connection alone", () => {
    const client = { internal: { app }, connect: { client: { displayName: "Live arc" } } };
    expect(appAnswerer(client)).toEqual({
      via: ARC_APP_SOURCE_CHANNEL,
      from: { senderId: "app:arc:arc-live", displayName: "Live arc" },
    });
  });

  it("falls back to the app's name without a title, and is nothing for a connection that is no app", () => {
    expect(appAnswerer({ internal: { app }, connect: { client: { displayName: "  " } } })?.from.displayName).toBe(
      "arc-live",
    );
    expect(appAnswerer({ internal: {} })).toBeUndefined();
    expect(appAnswerer(undefined)).toBeUndefined();
  });
});
