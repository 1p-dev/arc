import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideHarnessPermission } from "./approvals.js";

const OPTIONS = [
  { optionId: "always", kind: "allow_always" },
  { optionId: "once", kind: "allow_once" },
  { optionId: "never", kind: "reject_always" },
  { optionId: "no", kind: "reject_once" },
];

describe("decideHarnessPermission", () => {
  it("approves with the allow-once option, never the always one, which Codex keeps as a rule of its home", () => {
    expect(decideHarnessPermission({ options: OPTIONS, toolKind: "edit", readOnly: false })).toEqual({
      outcome: "selected",
      optionId: "once",
      allowed: true,
    });
  });

  it("refuses once when only an always option would allow the call", () => {
    expect(
      decideHarnessPermission({
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "no", kind: "reject_once" },
        ],
        toolKind: "execute",
        readOnly: false,
      }),
    ).toEqual({ outcome: "selected", optionId: "no", allowed: false, refusal: "no-allow-option" });
  });

  it.each(["edit", "delete", "move", "execute", "switch_mode"])(
    "refuses a %s call in a read-only session, with the reject-once option",
    (toolKind) => {
      expect(decideHarnessPermission({ options: OPTIONS, toolKind, readOnly: true })).toEqual({
        outcome: "selected",
        optionId: "no",
        allowed: false,
        refusal: "read-only",
      });
    },
  );

  it("still allows a read in a read-only session", () => {
    expect(decideHarnessPermission({ options: OPTIONS, toolKind: "read", readOnly: true }).allowed).toBe(true);
  });

  it("cancels rather than choose reject-always when there is no reject-once option", () => {
    expect(
      decideHarnessPermission({
        options: [{ optionId: "never", kind: "reject_always" }],
        toolKind: "edit",
        readOnly: true,
      }),
    ).toEqual({ outcome: "cancelled", allowed: false, refusal: "read-only" });
  });

  // Security review of arc/ha-int 60122f12a3, H3: under approve-all a folder session on a paired computer ran a command
  // outside its sandbox and edited ~/.ssh/authorized_keys. Approve-all holds only for computer reach.
  describe("a folder session on a paired computer", () => {
    const FOLDERS = ["/home/sam/.player-one/agents/robin"];
    const decide = (toolKind: string, locations: string[] = []) =>
      decideHarnessPermission({ options: OPTIONS, toolKind, readOnly: false, folders: FOLDERS, locations }).allowed;

    it("says it refused a call for leaving the folder", () => {
      expect(
        decideHarnessPermission({
          options: OPTIONS,
          toolKind: "edit",
          readOnly: false,
          folders: FOLDERS,
          locations: ["/etc/passwd"],
        }),
      ).toMatchObject({ allowed: false, refusal: "outside-folder" });
    });

    it("refuses a command that leaves the sandbox, and a change of mode", () => {
      expect(decide("execute", ["/home/sam/.player-one/agents/robin/build.sh"])).toBe(false);
      expect(decide("switch_mode")).toBe(false);
    });

    it("allows an edit inside its folder, and reads anywhere", () => {
      expect(decide("edit", ["/home/sam/.player-one/agents/robin/src/app.ts"])).toBe(true);
      expect(decide("edit", ["/home/sam/.player-one/agents/robin"])).toBe(true);
      expect(decide("read", ["/etc/hosts"])).toBe(true);
      expect(decide("fetch")).toBe(true);
    });

    it.each([
      ["~/.ssh/authorized_keys", "/home/sam/.ssh/authorized_keys"],
      ["a .. out of the folder", "/home/sam/.player-one/agents/robin/../../../.zshrc"],
      ["a sibling whose name starts the same", "/home/sam/.player-one/agents/robin-evil/x"],
      ["a relative path", "src/app.ts"],
      ["a NUL byte", "/home/sam/.player-one/agents/robin/x\0/../../../../etc/passwd"],
      [
        "a backslash, which is no separator there, so a sibling's name",
        "/home/sam/.player-one/agents/robin\\..\\..\\x",
      ],
    ])("refuses an edit with %s", (_why, file) => {
      expect(decide("edit", [file])).toBe(false);
    });

    it("refuses an edit, delete or move that names no location, or one inside and one outside", () => {
      for (const kind of ["edit", "delete", "move"]) {
        expect(decide(kind, []), kind).toBe(false);
        expect(decide(kind, ["/home/sam/.player-one/agents/robin/a", "/home/sam/.bashrc"]), kind).toBe(false);
      }
    });

    it("reads a path as written on the computer, never through a link on this installation", () => {
      // Here, `link` is a link to `real`: through this filesystem an edit in `link` would read as one in `real`.
      const here = fs.mkdtempSync(path.join(os.tmpdir(), "p1-harness-folder-"));
      try {
        fs.mkdirSync(path.join(here, "real"));
        fs.symlinkSync(path.join(here, "real"), path.join(here, "link"));
        const allowed = decideHarnessPermission({
          options: OPTIONS,
          toolKind: "edit",
          readOnly: false,
          folders: [path.join(here, "real")],
          locations: [path.join(here, "link", "x")],
        }).allowed;
        expect(allowed).toBe(false);
      } finally {
        fs.rmSync(here, { recursive: true, force: true });
      }
    });

    it("leaves a session with no folders, computer reach's, to approve-all", () => {
      expect(decideHarnessPermission({ options: OPTIONS, toolKind: "execute", readOnly: false }).allowed).toBe(true);
    });
  });
});
