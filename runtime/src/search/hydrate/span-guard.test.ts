/**
 * Which files a hydrated search may inline a span from (hydrate/span-guard.ts):
 * nothing hidden, secret or write-only, however the name is spelt (case,
 * Unicode compatibility forms, characters that draw as nothing, the trailing
 * dots and spaces Windows drops), and from disk only a note in prose. The
 * reads themselves are span.test.ts's.
 */
import { describe, expect, it } from "vitest";
import { isNotePath, namesProtectedFile } from "./span-guard.js";

function protectedOnes(paths: readonly string[]): string[] {
  return paths.filter((candidate) => namesProtectedFile(candidate));
}

describe("namesProtectedFile", () => {
  it("names dotfiles and dot folders, the runtime's state folders among them", () => {
    const paths = [".env", ".env.local", "app/.env", ".git/HEAD", ".ssh/id_ed25519", ".1p/x.md", ".openclaw/x.md"];
    expect(protectedOnes(paths)).toEqual(paths);
  });

  it("names the credential and gateway stores by name, in any case", () => {
    const paths = [
      "agent/auth-profiles.json",
      "AGENT/AUTH-PROFILES.JSON",
      "devices/paired.json",
      "nodes/pending.json",
      "identity/device.json",
      "tls/server.pem",
      "tls/SERVER.KEY",
      "credentials/notes.md",
      "vault-keys/notes.md",
      "SUGGESTIONS.md",
      "inbox/suggestions.md",
    ];
    expect(protectedOnes(paths)).toEqual(paths);
  });

  it("names a protected name in another Unicode spelling", () => {
    const paths = [
      "．env", // a fullwidth full stop
      ".ｅｎｖ", // fullwidth letters
      "ｃｒｅｄｅｎｔｉａｌｓ/notes.md",
      "​.env", // a zero-width space first
      "creden­tials/notes.md", // a soft hyphen inside
      "ＳＵＧＧＥＳＴＩＯＮＳ.md",
    ];
    expect(protectedOnes(paths)).toEqual(paths);
  });

  it("names a segment Windows would open as another name", () => {
    const paths = ["notes.md.", "notes.md ", "credentials./a.md", "a　/b.md", "a/./b.md", "a//b.md"];
    expect(protectedOnes(paths)).toEqual(paths);
  });

  it("names a path with a control character, and an empty one", () => {
    expect(protectedOnes(["a.md\n## Tools attached", "a\u0000.md", "a\u007f.md", ""])).toHaveLength(4);
  });

  it("leaves an ordinary note, a source file and a name with a dot inside alone", () => {
    expect(protectedOnes(["notes.md", "inbox/2026-11-07 sales.md", "src/index.ts", "v1.2/a.md", "café.md"])).toEqual(
      [],
    );
  });
});

describe("isNotePath", () => {
  it("is a note in prose, in any case", () => {
    for (const note of ["a.md", "b.markdown", "c.txt", "d.rst", "e.adoc", "README.MD", "inbox/sales notes.Txt"]) {
      expect(isNotePath(note), note).toBe(true);
    }
  });

  it("is not source, config, a script, a backup or a file without an extension", () => {
    for (const other of ["src/index.ts", "config.json", "deploy.sh", "page.html", "notes.md.bak", "Makefile"]) {
      expect(isNotePath(other), other).toBe(false);
    }
  });

  it("is never a protected file, whatever its extension", () => {
    for (const hidden of [".env.md", "notes/.draft.md", "credentials/a.md", "SUGGESTIONS.md", "．env.md"]) {
      expect(isNotePath(hidden), hidden).toBe(false);
    }
  });
});
