import { afterEach, expect, test, vi } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";

vi.mock("@lydell/node-pty", () => ({
  spawn: () => {
    const err = new Error("spawn EBADF");
    (err as NodeJS.ErrnoException).code = "EBADF";
    throw err;
  },
}));

afterEach(() => {
  resetProcessRegistryForTests();
  vi.clearAllMocks();
});

test("exec falls back when PTY spawn fails", async () => {
  const tool = createExecTool({ allowBackground: false, security: "full", ask: "off" });
  const result = await tool.execute("toolcall", {
    command: "printf ok",
    pty: true,
  });

  expect(result.details.status).toBe("completed");
  // Since 2565a4ac2 the command's output is the first text block, byte-exact,
  // and warnings ride in their own block after it.
  const blocks = (result.content ?? []).filter((item) => item.type === "text").map((item) => item.text ?? "");
  expect(blocks[0]).toContain("ok");
  expect(blocks.join("\n")).toContain("PTY spawn failed");
});
