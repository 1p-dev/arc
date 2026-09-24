import { describe, expect, it, vi } from "vitest";
import { SANDBOX_AGENT_CLI, setSandboxAdminRights } from "./admin-rights.js";

describe("a sandboxed agent's admin rights", () => {
  it("are given and taken away through the sandbox-agent tool, without a password prompt", async () => {
    const run = vi.fn(async () => ({}));

    await setSandboxAdminRights("website", true, run);
    await setSandboxAdminRights("website", false, run);

    expect(run.mock.calls).toEqual([
      [["-n", SANDBOX_AGENT_CLI, "admin", "enable", "website"]],
      [["-n", SANDBOX_AGENT_CLI, "admin", "disable", "website"]],
    ]);
  });

  it("say why when the tool refuses", async () => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error("exit 1"), { stderr: "unknown agent website\n" });
    });

    await expect(setSandboxAdminRights("website", true, run)).rejects.toThrow(
      "Could not give website's admin rights: unknown agent website",
    );
  });
});
