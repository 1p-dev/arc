import { describe, expect, it } from "vitest";
import { ARC_APP_SOURCE_CHANNEL, appAnswerer } from "./index.js";

const app = {
  source: "arc" as const,
  name: "arc-live",
  title: "Live arc",
  scopeProjectId: "proj_test",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
};

describe("who answered when an app answers an operator request", () => {
  it("is the operator from that app: its channel, its key and its minted title, from the connection's mark alone", () => {
    // What the connect frame says about its client is not read: the title is the credential's.
    const client = { internal: { app }, connect: { client: { displayName: "Spoofed" } } };
    expect(appAnswerer(client)).toEqual({
      via: ARC_APP_SOURCE_CHANNEL,
      from: { senderId: "app:arc:arc-live", displayName: "Live arc" },
    });
  });

  it("falls back to the app's name without a title, and is nothing for a connection that is no app", () => {
    expect(appAnswerer({ internal: { app: { ...app, title: "  " } } })?.from.displayName).toBe("arc-live");
    expect(appAnswerer({ internal: {} })).toBeUndefined();
    expect(appAnswerer(undefined)).toBeUndefined();
  });
});
