import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalsResolved } from "../infra/exec-approvals.js";
import { captureEnv } from "../test-utils/env.js";
import { sanitizeBinaryOutput } from "./shell-utils.js";

const isWin = process.platform === "win32";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("../infra/shell-env.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../infra/shell-env.js")>();
  return {
    ...mod,
    getShellPathFromLoginShell: vi.fn(() => "/custom/bin:/opt/bin"),
    resolveShellEnvFallbackTimeoutMs: vi.fn(() => 1234),
  };
});

vi.mock("../infra/exec-approvals.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../infra/exec-approvals.js")>();
  const approvals: ExecApprovalsResolved = {
    path: "/tmp/exec-approvals.json",
    socketPath: "/tmp/exec-approvals.sock",
    token: "token",
    defaults: {
      security: "full",
      ask: "off",
      askFallback: "full",
      autoAllowSkills: false,
    },
    agent: {
      security: "full",
      ask: "off",
      askFallback: "full",
      autoAllowSkills: false,
    },
    permission: null,
    allowlist: [],
    file: {
      version: 1,
      socket: { path: "/tmp/exec-approvals.sock", token: "token" },
      defaults: {
        security: "full",
        ask: "off",
        askFallback: "full",
        autoAllowSkills: false,
      },
      agents: {},
    },
  };
  return { ...mod, resolveExecApprovals: () => approvals };
});

const { createExecTool } = await import("./bash-tools.exec.js");
const { getShellPathFromLoginShell } = await import("../infra/shell-env.js");

const normalizeText = (value?: string) =>
  sanitizeBinaryOutput(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

const normalizePathEntries = (value?: string) =>
  normalizeText(value)
    .split(/[:\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

describe("exec PATH login shell merge", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeEach(() => {
    envSnapshot = captureEnv(["PATH", "SHELL"]);
  });

  afterEach(() => {
    envSnapshot.restore();
  });

  it("merges login-shell PATH for host=gateway", async () => {
    if (isWin) {
      return;
    }
    process.env.PATH = "/usr/bin";

    const shellPathMock = vi.mocked(getShellPathFromLoginShell);
    shellPathMock.mockClear();
    shellPathMock.mockReturnValue("/custom/bin:/opt/bin");

    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });
    const result = await tool.execute("call1", { command: "echo $PATH" });
    const entries = normalizePathEntries(result.content.find((c) => c.type === "text")?.text);

    expect(entries).toEqual(["/custom/bin", "/opt/bin", "/usr/bin"]);
    expect(shellPathMock).toHaveBeenCalledTimes(1);
  });

  it("sets PLAYER_ONE_SHELL for host=gateway commands", async () => {
    if (isWin) {
      return;
    }

    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });
    const result = await tool.execute("call-player-one-shell", {
      command: 'printf "%s" "${PLAYER_ONE_SHELL:-}"',
    });
    const value = normalizeText(result.content.find((c) => c.type === "text")?.text);

    expect(value).toBe("exec");
  });

  it("throws security violation when env.PATH is provided", async () => {
    if (isWin) {
      return;
    }
    process.env.PATH = "/usr/bin";

    const shellPathMock = vi.mocked(getShellPathFromLoginShell);
    shellPathMock.mockClear();

    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call1", {
        command: "echo $PATH",
        env: { PATH: "/explicit/bin" },
      }),
    ).rejects.toThrow(/Security Violation: Custom 'PATH' variable is forbidden/);

    expect(shellPathMock).not.toHaveBeenCalled();
  });

  it("fails closed when a blocked runtime override key is requested", async () => {
    if (isWin) {
      return;
    }
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call-blocked-runtime-env", {
        command: "echo ok",
        env: { CLASSPATH: "/tmp/evil-classpath" },
      }),
    ).rejects.toThrow(/Security Violation: Environment variable 'CLASSPATH' is forbidden during host execution\./);
  });

  it("does not apply login-shell PATH when probe rejects unregistered absolute SHELL", async () => {
    if (isWin) {
      return;
    }
    process.env.PATH = "/usr/bin";
    const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-shell-env-"));
    const unregisteredShellPath = path.join(shellDir, "unregistered-shell");
    fs.writeFileSync(unregisteredShellPath, '#!/bin/sh\nexec /bin/sh "$@"\n', {
      encoding: "utf8",
      mode: 0o755,
    });
    process.env.SHELL = unregisteredShellPath;

    try {
      const shellPathMock = vi.mocked(getShellPathFromLoginShell);
      shellPathMock.mockClear();
      shellPathMock.mockImplementation((opts) =>
        opts.env.SHELL?.trim() === unregisteredShellPath ? null : "/custom/bin:/opt/bin",
      );

      const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });
      const result = await tool.execute("call1", { command: "echo $PATH" });
      const entries = normalizePathEntries(result.content.find((c) => c.type === "text")?.text);

      expect(entries).toEqual(["/usr/bin"]);
      expect(shellPathMock).toHaveBeenCalledTimes(1);
      expect(shellPathMock).toHaveBeenCalledWith(
        expect.objectContaining({
          env: process.env,
          timeoutMs: 1234,
        }),
      );
    } finally {
      fs.rmSync(shellDir, { recursive: true, force: true });
    }
  });
});

describe("exec host env validation", () => {
  it("blocks LD_/DYLD_ env vars on host execution", async () => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call1", {
        command: "echo ok",
        env: { LD_DEBUG: "1" },
      }),
    ).rejects.toThrow(/Security Violation: Environment variable 'LD_DEBUG' is forbidden/);
  });

  // #422: nothing resolves a Vault reference in `env`, so before this guard the
  // placeholder reached the command as literal text with no error and exit 0.
  it("refuses a Vault reference passed through the env parameter", async () => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call-env-vault-ref", {
        command: "printf '%s' \"$SMOKE\"",
        env: { SMOKE: "vault:{11111111-2222-3333-4444-555555555555}" },
      }),
    ).rejects.toThrow(
      /exec denied: the env parameter does not resolve Vault references, so 'SMOKE'[\s\S]*player-one-vault env SMOKE=vault:\{11111111-2222-3333-4444-555555555555\} -- <command>/,
    );
  });

  it("refuses a bare Vault reference passed through the env parameter", async () => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("call-env-bare-vault-ref", {
        command: "echo ok",
        env: { TOKEN: "Bearer vault:11111111-2222-3333-4444-555555555555" },
      }),
    ).rejects.toThrow(/exec denied: the env parameter does not resolve Vault references/);
  });

  it("leaves an ordinary env value that merely mentions vault alone", async () => {
    if (isWin) {
      return;
    }
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    const result = await tool.execute("call-env-plain", {
      command: "printf '%s' \"$VAULT_HINT\"",
      env: { VAULT_HINT: "vault-native" },
    });
    const output = normalizeText(result.content.find((c) => c.type === "text")?.text);
    expect(output).toContain("vault-native");
  });

  it("strips dangerous inherited env vars from host execution", async () => {
    if (isWin) {
      return;
    }
    const original = process.env.SSLKEYLOGFILE;
    process.env.SSLKEYLOGFILE = "/tmp/player-one-ssl-keys.log";
    try {
      const { createExecTool } = await import("./bash-tools.exec.js");
      const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });
      const result = await tool.execute("call1", {
        command: "printf '%s' \"${SSLKEYLOGFILE:-}\"",
      });
      const output = normalizeText(result.content.find((c) => c.type === "text")?.text);
      expect(output).not.toContain("/tmp/player-one-ssl-keys.log");
    } finally {
      if (original === undefined) {
        delete process.env.SSLKEYLOGFILE;
      } else {
        process.env.SSLKEYLOGFILE = original;
      }
    }
  });

  it("defaults to sandbox when sandbox runtime is unavailable", async () => {
    const tool = createExecTool({ security: "full", ask: "off" });

    const result = await tool.execute("call1", {
      command: "echo ok",
    });
    const blocks = result.content.filter((c) => c.type === "text").map((c) => normalizeText(c.text));
    const [output, ...notices] = blocks;
    // The FIRST text block is the command's output, and nothing else. #386's
    // reason stands whole: callers parse that text, and a banner welded to it
    // corrupts them -- which is what a prefixed warning did to `exec PATH
    // handling > prepends configured path entries` at v0.3.198.
    expect(output).toContain("ok");
    expect(output).not.toContain("Warning:");
    expect(output).not.toContain("no sandbox runtime is available for this session");
    // 0.3.197 shakedown N5: the sentence is addressed to the CALLER ("Set
    // tools.exec.host explicitly"), and it used to reach only the runtime log,
    // four times verbatim on the tenant against zero in any tool result. It is
    // now in both -- in its own content block, which the model reads with the
    // rest of the result -- and still ONCE per tool instance.
    const noticeText = notices.join("\n");
    expect(noticeText).toContain("no sandbox runtime is available for this session");
    expect(noticeText).toContain("gateway host");
    expect(noticeText).toContain("Set tools.exec.host explicitly");

    // 0.3.196 shakedown N10. The call above OMITTED host and ran on the gateway
    // host; naming that host runs too, because the implicit sandbox default
    // with no runtime is not a policy. Before this it was refused as "exec host
    // not allowed ... tools.exec.host=sandbox", against a key nobody had set,
    // while the warning on the omitted call invited exactly this request.
    const explicit = await tool.execute("call2", {
      command: "echo ok",
      host: "gateway",
    });
    const explicitBlocks = explicit.content.filter((c) => c.type === "text").map((c) => normalizeText(c.text));
    expect(explicitBlocks[0]).toContain("ok");
    // Said once per tool instance: the second call carries no warning block at
    // all. Read across EVERY block, or moving the warning out of the output
    // block would make this assertion vacuous.
    expect(explicitBlocks.join("\n")).not.toContain("Warning:");
  });

  it("fails closed when sandbox host is explicitly configured without sandbox runtime", async () => {
    const tool = createExecTool({ host: "sandbox", security: "full", ask: "off" });

    await expect(
      tool.execute("call1", {
        command: "echo ok",
      }),
    ).rejects.toThrow(/sandbox runtime is unavailable/);
  });

  // Issue #386, and the customer's own two error strings from Zendesk 2380,
  // logged 46 seconds apart as the agent bounced between them. Each refusal was
  // correct alone; the defect was that neither named the other, so the pair had
  // no route out and the coordinator retried a condition no retry could clear.
  it("answers BOTH call shapes with one escalating condition when no host is reachable", async () => {
    const tool = createExecTool({ host: "sandbox", security: "full", ask: "off" });

    const refusals = await Promise.all(
      [{ command: "echo ok" }, { command: "echo ok", host: "gateway" as const }].map((args) =>
        tool
          .execute("call1", args)
          .then(() => null)
          .catch((error: unknown) => (error instanceof Error ? error.message : String(error))),
      ),
    );

    for (const message of refusals) {
      expect(message).toBeTruthy();
      // Pre-fix, the runtime request answered "exec host not allowed ...
      // configure tools.exec.host=sandbox", i.e. set the value already refusing
      // the call, which sent the caller back to the other refusal.
      expect(message).toContain("no supported execution route");
      expect(message).toContain("Retrying cannot succeed");
      expect(message).toContain("nextAction: escalate_to_operator");
    }
  });
});
