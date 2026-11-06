// The reading of the access contract: what a `sidekick.mode.changed` payload is
// allowed to say, and what it leaves behind in a node's capability list. The
// companion's half of the same agreement is `core/crates/mode/src/access.rs` in
// the sidekick repository (`access_caps`, `Mode::parse`).

import { describe, expect, it } from "vitest";
import {
  parseSidekickTools,
  readSidekickAllFilesAccessFromCaps,
  readSidekickFileGrantsFromCaps,
  readSidekickToolsFromCaps,
  sidekickCapsAdmitShell,
  sidekickFileReachFromCaps,
  sidekickToolLabel,
  sidekickToolList,
  sameSidekickTools,
  withSidekickAccessCaps,
} from "./sidekick-mode.js";

/** A connected computer in Change things: See the screen and Run commands, one folder. */
const CONNECTED = [
  "vault.substitute",
  "sidekick.shell:zsh",
  "sidekick.files:rw:Documents",
  "sidekick.mode:control",
  "sidekick.tool:screen",
  "sidekick.tool:shell",
];

describe("withSidekickAccessCaps", () => {
  it("replaces the mode and the whole ticked set, and keeps every other capability", () => {
    const caps = withSidekickAccessCaps(CONNECTED, "control", ["files", "screen"]);

    expect(caps).toEqual([
      "vault.substitute",
      "sidekick.shell:zsh",
      "sidekick.files:rw:Documents",
      "sidekick.mode:control",
      // The contract's order, not the caller's, so the same ticks cannot reach
      // the registry in two spellings and move a cached prompt prefix.
      "sidekick.tool:screen",
      "sidekick.tool:files",
    ]);
    expect(readSidekickToolsFromCaps(caps)).toEqual(["screen", "files"]);
    expect(sidekickCapsAdmitShell(caps)).toBe(false);
  });

  it("clears the ticks on an empty set and leaves them on a missing one", () => {
    expect(withSidekickAccessCaps(CONNECTED, "control", []).filter((cap) => cap.startsWith("sidekick.tool:"))).toEqual(
      [],
    );
    // Nothing said is not nothing ticked: an older companion sends no `tools`.
    expect(readSidekickToolsFromCaps(withSidekickAccessCaps(CONNECTED, "observe"))).toEqual(["screen", "shell"]);
    expect(withSidekickAccessCaps(CONNECTED, "observe")).toContain("sidekick.mode:observe");
    expect(withSidekickAccessCaps(CONNECTED, "observe")).not.toContain("sidekick.mode:control");
  });

  it("never touches the granted folders, which this event does not carry", () => {
    const caps = withSidekickAccessCaps(CONNECTED, "observe", ["screen"]);

    expect(readSidekickFileGrantsFromCaps(caps)).toEqual([{ name: "Documents", access: "rw" }]);
    expect(caps).toContain("sidekick.files:rw:Documents");
  });

  it("writes one cap per tick, whatever arrives twice", () => {
    const caps = withSidekickAccessCaps(["sidekick.tool:shell", "sidekick.tool:shell"], "control", ["shell", "shell"]);

    expect(caps).toEqual(["sidekick.mode:control", "sidekick.tool:shell"]);
    expect(sidekickCapsAdmitShell(caps)).toBe(true);
  });

  it("takes a computer with no capabilities at all", () => {
    expect(withSidekickAccessCaps(undefined, "full-access", ["screen", "act", "shell", "files"])).toEqual([
      "sidekick.mode:full-access",
      "sidekick.tool:screen",
      "sidekick.tool:act",
      "sidekick.tool:shell",
      "sidekick.tool:files",
    ]);
  });
});

describe("parseSidekickTools for a browser", () => {
  it("reads the browser's own boxes, in the browser's own order", () => {
    expect(parseSidekickTools(["act", "page"], "browser")).toEqual(["page", "act"]);
    expect(parseSidekickTools(["page", "shell", "files", "screen"], "browser")).toEqual(["page"]);
  });

  it("still drops page for a computer, which has no such box", () => {
    expect(parseSidekickTools(["page", "screen"])).toEqual(["screen"]);
    expect(parseSidekickTools(["page", "screen"], "desktop")).toEqual(["screen"]);
  });

  it("names the boxes as each surface shows them", () => {
    expect(sidekickToolLabel("act")).toBe("Act on the screen");
    expect(sidekickToolLabel("act", "browser")).toBe("Act on the page");
    expect(sidekickToolLabel("page", "browser")).toBe("See the page");
    expect(sidekickToolLabel("shell", "browser")).toBe("shell");
  });
});

describe("parseSidekickTools", () => {
  it("tells nothing said from nothing ticked", () => {
    expect(parseSidekickTools(undefined)).toBeUndefined();
    expect(parseSidekickTools("screen")).toBeUndefined();
    expect(parseSidekickTools({ screen: true })).toBeUndefined();
    expect(parseSidekickTools([])).toEqual([]);
  });

  it("drops a name it cannot place rather than refusing the whole change", () => {
    // A companion newer than this gateway may tick something it has never heard
    // of; throwing here would leave the registry on the connect frame's set,
    // which is the defect (#740).
    expect(parseSidekickTools(["shell", "camera", 7, null, "screen"])).toEqual(["screen", "shell"]);
  });

  it("reads the contract's spellings, in the contract's order", () => {
    expect(parseSidekickTools([" Files ", "SCREEN", "act"])).toEqual(["screen", "act", "files"]);
  });
});

describe("the ticked set as a line reads it", () => {
  it("names the ticks, or says none", () => {
    expect(sidekickToolList(["screen", "files"])).toBe("screen, files");
    expect(sidekickToolList([])).toBe("none");
  });

  it("compares two sets without caring how they were built", () => {
    expect(sameSidekickTools(parseSidekickTools(["shell", "screen"]) ?? [], ["screen", "shell"])).toBe(true);
    expect(sameSidekickTools(["screen"], ["screen", "shell"])).toBe(false);
    expect(sameSidekickTools(["act"], ["shell"])).toBe(false);
  });
});

describe("how far the file verbs reach", () => {
  // Full access is every folder the account can open, read-write, advertised
  // as one capability and no folder token at all
  // (private-repo/1p/plans/sidekick/sections/05-full-access.md, settled 2026-09-17; Sidekick 0b070fe).
  it("reads the access the whole-machine capability carries", () => {
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.mode:full-access", "sidekick.files.all:rw"])).toBe("rw");
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.all:RW"]), "case is not a different answer").toBe("rw");
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.all: r "])).toBe("r");
  });

  it("drops a value it cannot place, rather than inventing a reach", () => {
    // Same reasoning as a malformed grant: a reach the gateway made up has the
    // model plan work the computer will refuse.
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.all:x"])).toBeUndefined();
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.all:"])).toBeUndefined();
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.allrw"])).toBeUndefined();
    expect(readSidekickAllFilesAccessFromCaps(CONNECTED), "granted folders are not everything").toBeUndefined();
    expect(readSidekickAllFilesAccessFromCaps(undefined)).toBeUndefined();
    expect(readSidekickAllFilesAccessFromCaps([])).toBeUndefined();
  });

  it("takes the first value it can read when a companion sends two", () => {
    expect(readSidekickAllFilesAccessFromCaps(["sidekick.files.all:nonsense", "sidekick.files.all:r"])).toBe("r");
  });

  it("names everything in the clause a refusal reads, and never an empty string", () => {
    // The defect the clause exists for: a computer in Full access advertises no
    // folder, so reading only the grants leaves a refusal telling somebody to
    // add a folder on a page that shows no list.
    expect(sidekickFileReachFromCaps(["sidekick.mode:full-access", "sidekick.files.all:rw"])).toBe("everything rw");
    expect(sidekickFileReachFromCaps(CONNECTED)).toBe("Documents rw");
    expect(sidekickFileReachFromCaps([])).toBe("");
  });

  it("lets everything supersede the folders a companion still advertises", () => {
    // Leaving Full access puts the saved grants back, so a companion may send
    // both. Everything is the reach; the list is the view it returns to.
    expect(sidekickFileReachFromCaps(["sidekick.files:r:Documents", "sidekick.files.all:rw"])).toBe("everything rw");
  });

  it("leaves the whole-machine capability alone on a mode change", () => {
    // `sidekick.mode.changed` carries no file reach at all, so neither prefix is
    // touched: the folder grants were already kept, and so is this.
    const caps = withSidekickAccessCaps(["sidekick.mode:full-access", "sidekick.files.all:rw"], "control", ["files"]);
    expect(caps).toContain("sidekick.files.all:rw");
    expect(readSidekickAllFilesAccessFromCaps(caps)).toBe("rw");
  });
});
