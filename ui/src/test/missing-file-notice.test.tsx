/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  MissingFileOr,
  isMissingFileError,
  parseMissingFilePath,
} from "@/components/MissingFileNotice";

/**
 * The parser decides whether an operator sees a sentence or a stack trace, so
 * it is the part worth pinning: too eager and a real error gets dressed up as
 * a missing file, too shy and the raw ENOENT is back.
 */
describe("parseMissingFilePath", () => {
  it("takes the path out of a Node ENOENT message", () => {
    const message =
      "ENOENT: no such file or directory, stat '/home/node/.openclaw/workspaces/projects/d8109a7a/flows/shakedown-e2e-t0823-0548/FLOW.md'";
    expect(parseMissingFilePath(message)).toBe(
      "/home/node/.openclaw/workspaces/projects/d8109a7a/flows/shakedown-e2e-t0823-0548/FLOW.md",
    );
  });

  it("handles the other syscalls the same way", () => {
    expect(parseMissingFilePath("ENOENT: no such file or directory, open '/a/b.txt'"))
      .toBe("/a/b.txt");
  });

  it("falls back to an unquoted path rather than giving up", () => {
    expect(parseMissingFilePath("no such file or directory: /var/data/thing.json"))
      .toBe("/var/data/thing.json");
  });

  it("leaves errors that are not about a missing file alone", () => {
    expect(parseMissingFilePath("EACCES: permission denied, open '/root/secret'")).toBeNull();
    expect(parseMissingFilePath("Run not found")).toBeNull();
    expect(parseMissingFilePath("")).toBeNull();
    expect(isMissingFileError(null)).toBe(false);
  });
});

describe("MissingFileOr", () => {
  const ENOENT = "ENOENT: no such file or directory, stat '/ws/flows/demo/FLOW.md'";

  it("replaces a missing-file error with the panel, naming the file", () => {
    render(<MissingFileOr error={ENOENT} noun="flow"><p>raw</p></MissingFileOr>);

    expect(screen.getByText("This flow is missing")).toBeInTheDocument();
    // The file name leads; the full path is only in the copy control.
    expect(screen.getByText("FLOW.md")).toBeInTheDocument();
    expect(screen.queryByText("raw")).not.toBeInTheDocument();
    // The path stays copyable rather than being something to select out of a
    // sentence -- that is the whole point of the box.
    expect(
      screen.getByRole("button", { name: "Copy path /ws/flows/demo/FLOW.md" }),
    ).toBeInTheDocument();
  });

  it("shows the caller's own rendering for anything else", () => {
    render(<MissingFileOr error="Boom"><p>raw</p></MissingFileOr>);

    expect(screen.getByText("raw")).toBeInTheDocument();
    expect(screen.queryByText(/is missing/)).not.toBeInTheDocument();
  });
});
