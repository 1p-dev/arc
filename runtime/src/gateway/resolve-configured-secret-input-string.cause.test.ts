import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/types.js";
import { resolveConfiguredSecretInputString } from "./resolve-configured-secret-input-string.js";

/**
 * Why an unresolved SecretRef has to say what refused it.
 *
 * `resolveConfiguredSecretInputString` used to catch every resolution error and
 * report one sentence: "<path> SecretRef is unresolved (<ref>)." A resolver
 * timeout, a non-zero exit and a command path `assertSecurePath` refused all
 * read identically, and two lanes on 2026-09-04 guessed at the cause from it --
 * battery-187 row 1 (the CI runner's tool-cache node is not owned by the job,
 * so the exec provider refused the command before spawning anything) and
 * fix-reload-flake (a cold Node spawn against a 5s budget).
 *
 * The reason is built from fields chosen at the throw site, never from a
 * provider's free text: `parseExecValues` embeds the child's own
 * `errors[<id>].message`, and a vault resolver's message is whatever the caller
 * threw, so either can carry the value it failed to deliver. stdout -- the
 * channel the exec protocol carries values on -- never contributes.
 */
describe("resolveConfiguredSecretInputString exec resolution causes", () => {
  const isWindows = process.platform === "win32";
  function itPosix(name: string, fn: () => Promise<void> | void) {
    if (isWindows) {
      it.skip(name, fn);
      return;
    }
    it(name, fn);
  }

  let fixtureRoot = "";
  let caseId = 0;

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "secret-cause-"));
  });

  afterAll(async () => {
    if (fixtureRoot) {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  async function writeResolver(label: string, lines: string[], mode: number): Promise<string> {
    const dir = path.join(fixtureRoot, `${label}-${caseId++}`);
    await fs.mkdir(dir, { recursive: true });
    const scriptPath = path.join(dir, "resolver.sh");
    await fs.writeFile(scriptPath, `${["#!/bin/sh", ...lines].join("\n")}\n`, "utf8");
    await fs.chmod(scriptPath, mode);
    return scriptPath;
  }

  function execConfig(command: string, overrides: Record<string, unknown> = {}): PlayerOneConfig {
    return {
      secrets: {
        providers: {
          execmain: {
            source: "exec",
            command,
            passEnv: ["PATH"],
            ...overrides,
          },
        },
      },
    } as unknown as PlayerOneConfig;
  }

  const TOKEN_REF = { source: "exec", provider: "execmain", id: "openai/api-key" } as const;

  async function unresolvedReason(config: PlayerOneConfig): Promise<string> {
    const resolved = await resolveConfiguredSecretInputString({
      config,
      env: { PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      value: TOKEN_REF,
      path: "gateway.auth.token",
    });
    expect(resolved.value).toBeUndefined();
    expect(resolved.unresolvedRefReason).toBeDefined();
    return String(resolved.unresolvedRefReason);
  }

  itPosix("names the policy that refused a group- or world-writable command", async () => {
    const command = await writeResolver(
      "mode",
      ['printf \'{"protocolVersion":1,"values":{"openai/api-key":"resolver-token"}}\''],
      0o777,
    );

    const reason = await unresolvedReason(execConfig(command));

    // The old sentence stays the prefix: everything already keyed on it holds.
    expect(reason).toContain("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key)");
    expect(reason).toContain("secrets.providers.execmain.command");
    expect(reason).toContain("permissions are too open");
    expect(reason).toContain("mode=777");
    expect(reason).toContain(command);
  });

  itPosix("names the policy that refused a command owned by somebody else", async () => {
    if (process.getuid?.() === 0) {
      // As root there is no "somebody else" to be refused by, and the case
      // would pass for the wrong reason.
      return;
    }
    // /bin/sh is root-owned on every POSIX box this runs on and is not
    // group- or world-writable, so ownership is the only check left to fire.
    // This is the battery-187 shape: the runner's tool-cache node.
    const reason = await unresolvedReason(execConfig("/bin/sh", { allowSymlinkCommand: true }));

    expect(reason).toContain("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key)");
    expect(reason).toContain("must be owned by the current user");
    expect(reason).toContain(`uid=${String(process.getuid?.())}`);
  });

  itPosix("carries the exit code and the last stderr line of a resolver that fails", async () => {
    const command = await writeResolver(
      "exit",
      ['echo "vault: connecting" >&2', 'echo "vault: permission denied for gateway/token" >&2', "exit 3"],
      0o700,
    );

    const reason = await unresolvedReason(execConfig(command));

    expect(reason).toContain("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key)");
    expect(reason).toContain("exited with code 3");
    expect(reason).toContain("vault: permission denied for gateway/token");
    // The LAST line, so a chatty resolver does not bury the failure.
    expect(reason).not.toContain("vault: connecting");
  });

  itPosix("carries the budget a resolver overran", async () => {
    const command = await writeResolver("slow", ["sleep 5"], 0o700);

    const reason = await unresolvedReason(execConfig(command, { timeoutMs: 400, noOutputTimeoutMs: 10_000 }));

    expect(reason).toContain("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key)");
    expect(reason).toContain("timed out after 400ms");
  });

  itPosix("carries the no-output budget a silent resolver overran", async () => {
    const command = await writeResolver("silent", ["sleep 5"], 0o700);

    const reason = await unresolvedReason(execConfig(command, { timeoutMs: 10_000, noOutputTimeoutMs: 300 }));

    expect(reason).toContain("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key)");
    expect(reason).toContain("produced no output for 300ms");
  });

  itPosix("never puts the resolver's stdout in the reason", async () => {
    // The value channel. A resolver that answers and then fails must not have
    // its answer quoted into a boot warning.
    const command = await writeResolver(
      "leak-stdout",
      [
        'printf \'{"protocolVersion":1,"values":{"openai/api-key":"gateway-auth-plaintext-9f2c"}}\'',
        'echo "resolver refused to commit" >&2',
        "exit 3",
      ],
      0o700,
    );

    const reason = await unresolvedReason(execConfig(command));

    // Control that the finder works: the stderr line IS there, so an absent
    // stdout is an absence and not a dead assertion.
    expect(reason).toContain("resolver refused to commit");
    expect(reason).toContain("exited with code 3");
    expect(reason).not.toContain("gateway-auth-plaintext-9f2c");
  });

  itPosix("masks a credential a resolver printed on its own stderr", async () => {
    const command = await writeResolver(
      "leak-stderr",
      ['echo "upstream rejected sk-abcdefghijklmnopqrstuvwx for gateway/token" >&2', "exit 4"],
      0o700,
    );

    const reason = await unresolvedReason(execConfig(command));

    // Control: the rest of the line survives, so the assertion below is about
    // the credential and not about the line being dropped.
    expect(reason).toContain("upstream rejected");
    expect(reason).toContain("exited with code 4");
    expect(reason).not.toContain("sk-abcdefghijklmnopqrstuvwx");
  });

  itPosix("keeps the generic sentence when the failure's text came from the resolver", async () => {
    // `parseExecValues` embeds the child's own `errors[<id>].message`, which can
    // carry the value it failed to deliver. That failure is deliberately left
    // unclassified, so none of the child's words reach the sentence. This is the
    // boundary of the allow-list, and it is the reason the reason exists at all.
    const command = await writeResolver(
      "child-text",
      [
        'printf \'{"protocolVersion":1,"values":{},"errors":{"openai/api-key":{"message":"denied for gateway-auth-plaintext-9f2c"}}}\'',
      ],
      0o700,
    );

    const reason = await unresolvedReason(execConfig(command));

    expect(reason).toBe("gateway.auth.token SecretRef is unresolved (exec:execmain:openai/api-key).");
  });

  it("keeps the generic sentence when the resolver gave no reason to report", async () => {
    // An env miss has nothing to say beyond the ref label, and the sentence is
    // pinned byte for byte in commands/dashboard.links.test.ts and
    // commands/gateway-status/helpers.test.ts. This is the control that the
    // change is scoped to resolvers that answer with a cause.
    const resolved = await resolveConfiguredSecretInputString({
      config: {
        secrets: { providers: { default: { source: "env" } } },
      } as unknown as PlayerOneConfig,
      env: {} as NodeJS.ProcessEnv,
      value: "${MISSING_GATEWAY_TOKEN}",
      path: "gateway.auth.token",
    });

    expect(resolved.unresolvedRefReason).toBe(
      "gateway.auth.token SecretRef is unresolved (env:default:MISSING_GATEWAY_TOKEN).",
    );
  });
});
