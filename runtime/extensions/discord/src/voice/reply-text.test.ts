import { describe, expect, it } from "vitest";
import { discordVoiceReplyText } from "./reply-text.js";

describe("the text the Discord voice channel speaks", () => {
  it("never includes a progress note", () => {
    expect(discordVoiceReplyText([{ text: "[*] Checking the server\nAll services are up." }])).toBe(
      "All services are up.",
    );
  });

  it("joins the reply's text payloads and skips empty ones", () => {
    expect(discordVoiceReplyText([{ text: "First." }, { text: "  " }, {}, { text: "Second." }])).toBe(
      "First.\nSecond.",
    );
  });

  it("is empty for a reply that was only notes", () => {
    expect(discordVoiceReplyText([{ text: "[*] Looking it up" }])).toBe("");
  });
});
