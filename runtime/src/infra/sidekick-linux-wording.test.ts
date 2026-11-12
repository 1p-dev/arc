import { describe, expect, it } from "vitest";
import { classifyToolError } from "../agents/tools/tool-error-context.js";
import {
  isSidekickLinuxPlatform,
  SIDEKICK_LINUX_ACCESS_CHOICE,
  SIDEKICK_LINUX_FOLDER_READ_WRITE,
  SIDEKICK_LINUX_GRANT_FOLDER,
  SIDEKICK_LINUX_SHELL_NEEDS,
  sidekickLinuxModeRefusedText,
  sidekickLinuxToolNotGrantedText,
  sidekickRunCommandsRequirement,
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
    ...SIDEKICK_MODES.map((mode) =>
      sidekickLinuxModeRefusedText({ mode: "Off", needs: "Change things", choice: SIDEKICK_LINUX_ACCESS_CHOICE[mode] }),
    ),
    sidekickLinuxModeRefusedText({ mode: "a lower mode", needs: "Observe only" }),
    ...["screen", "act", "shell", "files", "camera", undefined].flatMap((tool) => [
      sidekickLinuxToolNotGrantedText({ tool, detail: "" }),
      sidekickLinuxToolNotGrantedText({ tool, detail: " (Sidekick on web-1 does not allow shell.run)" }),
    ]),
    // The requirement the exec picker names, whichever platforms are paired.
    ...[["linux"], ["linux", "win32"], ["linux", undefined], ["win32"], [undefined]].map((platforms) =>
      sidekickRunCommandsRequirement(platforms),
    ),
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
    // A mixed fleet is told both ways on purpose, and a fleet with no Linux node keeps the desktop
    // sentence, so those requirements are the sentences that name a tick.
    const desktopAware = new Set([
      sidekickRunCommandsRequirement(["linux", "win32"]),
      sidekickRunCommandsRequirement(["linux", undefined]),
      sidekickRunCommandsRequirement(["win32"]),
      sidekickRunCommandsRequirement([undefined]),
    ]);
    for (const sentence of sentences.filter((sentence) => !desktopAware.has(sentence))) {
      for (const word of DESKTOP_WORDS) {
        expect(sentence, `"${word}" in: ${sentence}`).not.toContain(word);
      }
    }
  });
});

describe("the requirement the exec picker names when no node can run commands", () => {
  it("says the sudo command when every paired node is Linux", () => {
    expect(sidekickRunCommandsRequirement(["linux"])).toBe(
      'with access set to Change things or Full access ("sudo sidekick access change")',
    );
    expect(sidekickRunCommandsRequirement(["linux", "Linux"])).not.toContain("ticked");
  });

  it("keeps the tick, word for word, when no paired node is Linux", () => {
    for (const platforms of [["win32", "darwin"], [undefined], ["ios", undefined], []]) {
      expect(sidekickRunCommandsRequirement(platforms)).toBe("with Run commands ticked or in Full access");
    }
  });

  it("names both ways when a Linux node is paired beside any other", () => {
    for (const platforms of [
      ["linux", "win32"],
      ["linux", undefined],
    ]) {
      const text = sidekickRunCommandsRequirement(platforms);
      expect(text).toContain("Run commands ticked or in Full access");
      expect(text).toContain("sudo sidekick access change");
    }
  });
});
