import * as nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildPrimaryMemoryReadSection,
  PRIMARY_MEMORY_READ_NOTE,
} from "../../plugin/src/primary-memory-prompt.js";

describe("primary memory prompt section", () => {
  it("loads the owning agent's READ.md with the memory note above it", async () => {
    const systemRoot = nodePath.join(
      nodePath.parse(process.cwd()).root,
      "workspaces",
      "iris",
      "memory",
    );
    const readFile = vi.fn().mockResolvedValue(
      "# How to read this memory\n\nSearch decisions first.\n",
    );

    const result = await buildPrimaryMemoryReadSection("iris", {
      getPrimaryMemorySystem: () => ({ system_root: systemRoot }),
      readFile,
      warn: vi.fn(),
    });

    expect(readFile).toHaveBeenCalledWith(nodePath.join(systemRoot, "READ.md"));
    expect(result).toBe(
      `## Primary memory READ.md\n\n${PRIMARY_MEMORY_READ_NOTE}\n\n# How to read this memory\n\nSearch decisions first.`,
    );
  });

  it("omits the section when the agent has no registered primary memory", async () => {
    const readFile = vi.fn();

    await expect(
      buildPrimaryMemoryReadSection("iris", {
        getPrimaryMemorySystem: () => null,
        readFile,
        warn: vi.fn(),
      }),
    ).resolves.toBe("");
    expect(readFile).not.toHaveBeenCalled();
  });

  it("fails open when the registry or READ.md cannot be read", async () => {
    const warn = vi.fn();

    await expect(
      buildPrimaryMemoryReadSection("iris", {
        getPrimaryMemorySystem: () => {
          throw new Error("registry unavailable");
        },
        readFile: vi.fn(),
        warn,
      }),
    ).resolves.toBe("");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("registry unavailable"));
  });
});
