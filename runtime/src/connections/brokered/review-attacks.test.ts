// Independent security review of #1177 at 55cc21a5 (arc-coder, 9 Dec 2026).
// Each case states what the review expects; a red here is a finding.
import { describe, expect, it } from "vitest";
import { maskableSecretValues } from "../../vault/maskable-values.js";
import { serializeBrokeredConnectionBundle } from "./bundle.js";
import { resolveRequestedBrokeredCapabilities } from "./flow.js";

describe("brokered review attacks", () => {
  it("B1: a start with no chosen services does not silently take every offered capability", () => {
    const offered = ["email.send", "calendar", "drive.picked"] as const;
    let picked: string[] | undefined;
    try {
      picked = resolveRequestedBrokeredCapabilities("google-workspace", offered, {});
    } catch {
      picked = undefined; // refusing is the expected outcome
    }
    expect(picked).toBeUndefined();
  });

  it("B2: the sealed connection blob in a brokered bundle is masked in transcripts like a refresh token", () => {
    const blob = "v1.eyJpIjoiaW5zdCIsInAiOiJnb29nbGUifQ.aXZpdml2aXZpdml2.Y3RjdGN0Y3RjdGN0Y3RjdGN0Y3Q";
    const material = serializeBrokeredConnectionBundle({
      provider: "google-workspace",
      clientId: "player-one-connect",
      connection: blob,
      scopes: ["https://www.googleapis.com/auth/gmail.send"],
      capabilities: ["email.send"],
    });
    try {
      expect(maskableSecretValues("oauth-bundle", material.toString("utf8"))).toContain(blob);
    } finally {
      material.fill(0);
    }
  });
});
