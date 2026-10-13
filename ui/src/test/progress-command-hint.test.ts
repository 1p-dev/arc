import { describe, expect, it } from "vitest";
import { readableCommand, toolHint } from "@/lib/progress-entries";

// The progress line names a running command by its text. A shell string's
// escape sequences read as a space there, never as a backslash and a letter
// (operator, 2026-10-13: "shouldnt see \n in the thinking").
describe("the command on the progress line", () => {
  it("reads \\n, \\r and \\t inside a command as a space", () => {
    expect(toolHint("exec", { command: "sleep 60; printf '60 seconds elapsed\\n'" })).toBe(
      "sleep 60; printf '60 seconds elapsed '",
    );
    expect(readableCommand("echo -e 'a\\tb\\r\\nc'")).toBe("echo -e 'a b  c'");
  });

  it("leaves a command without escapes as it is, and shows only its first line", () => {
    expect(toolHint("exec", { command: "ls -la\nwc -l notes.md" })).toBe("ls -la");
    expect(toolHint("bash", { command: "grep -n foo src/app.ts" })).toBe("grep -n foo src/app.ts");
  });
});
