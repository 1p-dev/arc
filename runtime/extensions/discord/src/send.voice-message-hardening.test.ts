import path from "node:path";
import { describe, expect, it } from "vitest";
import { sendVoiceMessageDiscord } from "./send.js";

/**
 * Moved here from the WhatsApp extension's media test, where it had been
 * squatting next to a duplicate of the gateway media loader (#423). It belongs
 * with Discord, and it deliberately mocks nothing: the point is that the real
 * SSRF policy and local-root guard reject these before any fetch or read.
 */
describe("Discord voice message input hardening", () => {
  it("rejects unsafe voice message inputs", async () => {
    const cases = [
      {
        name: "local path outside allowed media roots",
        candidate: path.join(process.cwd(), "package.json"),
        expectedMessage: /Local media path is not under an allowed directory/i,
      },
      {
        name: "private-network URL",
        candidate: "http://127.0.0.1/voice.ogg",
        expectedMessage: /Failed to fetch media|Blocked|private|internal/i,
      },
      {
        // Refused by its scheme, before it can be read as a path (#92 review).
        name: "non-http URL scheme",
        candidate: "rtsp://example.com/voice.ogg",
        expectedMessage: /is not a file path or a URL it fetches/i,
      },
    ] as const;

    for (const testCase of cases) {
      await expect(sendVoiceMessageDiscord("channel:123", testCase.candidate), testCase.name).rejects.toThrow(
        testCase.expectedMessage,
      );
    }
  });
});
