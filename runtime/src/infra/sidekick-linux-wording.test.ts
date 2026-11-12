import { describe, expect, it } from "vitest";
import { classifyToolError } from "../agents/tools/tool-error-context.js";
import {
  isSidekickLinuxPlatform,
  SIDEKICK_LINUX_FOLDER_READ_WRITE,
  SIDEKICK_LINUX_GRANT_FOLDER,
  SIDEKICK_LINUX_SHELL_NEEDS,
} from "./sidekick-linux-wording.js";
import { SIDEKICK_MODES, sidekickModeRefusalMessage } from "./sidekick-mode.js";

/** What an older runtime reads as a transient fault and retries (`tool-error-context.ts`). */
const RETRY_PHRASES = [
  "rate limit",
  "ratelimit",
  "overloaded",
  "timed out",
  "timeout",
  "temporarily",
  "try again",
  "econnreset",
  "socket hang up",
  "connection reset",
  "connection closed",
  "connection refused",
  "connection aborted",
];

/** Words that belong to the desktop's connection page and mean nothing on a server. */
const DESKTOP_WORDS = ["ticked", "tick ", "connection page", "picker", "Run commands", "checkbox"];

describe("isSidekickLinuxPlatform", () => {
  it("is true only for a node that declares linux", () => {
    expect(isSidekickLinuxPlatform("linux")).toBe(true);
    expect(isSidekickLinuxPlatform(" Linux ")).toBe(true);
    for (const other of ["win32", "darwin", "windows", "macos", "", undefined]) {
      expect(isSidekickLinuxPlatform(other)).toBe(false);
    }
  });
});

describe("the shell refusal the runtime builds itself", () => {
  it("keeps the desktop words on Windows, macOS and a node that declares nothing", () => {
    for (const platform of ["win32", "windows", "darwin", "macos", undefined]) {
      expect(sidekickModeRefusalMessage("Frank's PC", "observe", platform)).toBe(
        "Sidekick on Frank's PC is in Observe only; shell commands need Run commands ticked or Full access",
      );
    }
  });

  it("says the sudo command on Linux, word for word as the Sidekick service does", () => {
    expect(sidekickModeRefusalMessage("web-1", "observe", "linux")).toBe(
      'Sidekick on web-1 is in Observe only; shell commands need Change things or Full access. Ask whoever administers this computer to run "sudo sidekick access change"; "sidekick status" shows where access stands',
    );
    expect(sidekickModeRefusalMessage("web-1", "off", "linux")).toContain("is in Off;");
  });
});

describe("the Linux sentences are final, never a fault to retry", () => {
  const sentences = [
    ...SIDEKICK_MODES.map((mode) => sidekickModeRefusalMessage("web-1", mode, "linux")),
    SIDEKICK_LINUX_SHELL_NEEDS,
    SIDEKICK_LINUX_GRANT_FOLDER,
    SIDEKICK_LINUX_FOLDER_READ_WRITE,
  ];

  it("contain none of the words an older runtime retries on", () => {
    for (const sentence of sentences) {
      const lowered = sentence.toLowerCase();
      for (const phrase of RETRY_PHRASES) {
        expect(lowered, `"${phrase}" in: ${sentence}`).not.toContain(phrase);
      }
      // And the runtime's own classifier agrees, whatever the list above misses.
      expect(classifyToolError(sentence)?.kind, sentence).not.toBe("transient");
    }
  });

  it("never point at a page or a box a server does not have", () => {
    for (const sentence of sentences) {
      for (const word of DESKTOP_WORDS) {
        expect(sentence, `"${word}" in: ${sentence}`).not.toContain(word);
      }
    }
  });
});
