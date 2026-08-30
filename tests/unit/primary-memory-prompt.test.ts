import * as nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildPrimaryMemoryReadSection,
  PRIMARY_MEMORY_READ_NOTE,
} from "../../easyclaw/src/agents/prompt/primary-memory.js";

describe("primary memory prompt section", () => {
  it("loads the owning agent's READ.md with clearly labelled memory identity", async () => {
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
      getPrimaryMemorySystem: () => ({
        system_root: systemRoot,
        title: "Iris Memory",
        slug: "iris-memory",
        memory_id: "memory-iris",
      }),
      readFile,
      warn: vi.fn(),
    });

    expect(readFile).toHaveBeenCalledWith(nodePath.join(systemRoot, "READ.md"));
    expect(result).toBe(
      [
        "## Primary memory READ.md",
        "",
        "Primary Memory Space identity:",
        "- Name: Iris Memory",
        "- Slug: `iris-memory`",
        "- ID: `memory-iris`",
        "",
        PRIMARY_MEMORY_READ_NOTE,
        "",
        "# How to read this memory",
        "",
        "Search decisions first.",
      ].join("\n"),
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
