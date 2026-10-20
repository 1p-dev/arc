import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_DEFAULT_MAX_STDOUT_BYTES, SANDBOX_OUTPUT_LIMIT_CODE } from "./bounded-output.js";
import {
  buildExecRemoteCommand,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  runSshSandboxCommand,
  type SshSandboxSession,
} from "./ssh.js";

const sessions: SshSandboxSession[] = [];

afterEach(async () => {
  await Promise.all(
    sessions.splice(0).map(async (session) => {
      await disposeSshSandboxSession(session);
    }),
  );
});

describe("sandbox ssh helpers", () => {
  it("materializes inline ssh auth data into a temp config", async () => {
    const session = await createSshSandboxSessionFromSettings({
      command: "ssh",
      target: "peter@example.com:2222",
      strictHostKeyChecking: true,
      updateHostKeys: false,
      identityData: "PRIVATE KEY",
      certificateData: "SSH CERT",
      knownHostsData: "example.com ssh-ed25519 AAAATEST",
    });
    sessions.push(session);

    const config = await fs.readFile(session.configPath, "utf8");
    expect(config).toContain("Host player-one-sandbox");
    expect(config).toContain("HostName example.com");
    expect(config).toContain("User peter");
    expect(config).toContain("Port 2222");
    expect(config).toContain("StrictHostKeyChecking yes");
    expect(config).toContain("UpdateHostKeys no");

    const configDir = session.configPath.slice(0, session.configPath.lastIndexOf("/"));
    expect(await fs.readFile(`${configDir}/identity`, "utf8")).toBe("PRIVATE KEY\n");
    expect(await fs.readFile(`${configDir}/certificate.pub`, "utf8")).toBe("SSH CERT\n");
    expect(await fs.readFile(`${configDir}/known_hosts`, "utf8")).toBe("example.com ssh-ed25519 AAAATEST\n");
  });

  it("normalizes CRLF and escaped-newline private keys before writing temp files", async () => {
    const session = await createSshSandboxSessionFromSettings({
      command: "ssh",
      target: "peter@example.com:2222",
      strictHostKeyChecking: true,
      updateHostKeys: false,
      identityData:
        "-----BEGIN OPENSSH PRIVATE KEY-----\\nbGluZTE=\\r\\nbGluZTI=\\r\\n-----END OPENSSH PRIVATE KEY-----",
      knownHostsData: "example.com ssh-ed25519 AAAATEST",
    });
    sessions.push(session);

    const configDir = session.configPath.slice(0, session.configPath.lastIndexOf("/"));
    expect(await fs.readFile(`${configDir}/identity`, "utf8")).toBe(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nbGluZTE=\nbGluZTI=\n-----END OPENSSH PRIVATE KEY-----\n",
    );
  });

  it("normalizes mixed real and escaped newlines in private keys", async () => {
    const session = await createSshSandboxSessionFromSettings({
      command: "ssh",
      target: "peter@example.com:2222",
      strictHostKeyChecking: true,
      updateHostKeys: false,
      identityData: "-----BEGIN OPENSSH PRIVATE KEY-----\nline-1\\nline-2\n-----END OPENSSH PRIVATE KEY-----",
      knownHostsData: "example.com ssh-ed25519 AAAATEST",
    });
    sessions.push(session);

    const configDir = session.configPath.slice(0, session.configPath.lastIndexOf("/"));
    expect(await fs.readFile(`${configDir}/identity`, "utf8")).toBe(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nline-1\nline-2\n-----END OPENSSH PRIVATE KEY-----\n",
    );
  });

  it("wraps remote exec commands with env and workdir", () => {
    const command = buildExecRemoteCommand({
      command: "pwd && printenv TOKEN",
      workdir: "/sandbox/project",
      env: {
        TOKEN: "abc 123",
      },
    });
    expect(command).toContain(`'env'`);
    expect(command).toContain(`'TOKEN=abc 123'`);
    expect(command).toContain(`'cd '"'"'/sandbox/project'"'"' && pwd && printenv TOKEN'`);
  });
});

/**
 * A session whose `ssh` is a local script standing in for whatever the far
 * side does: the jail's user can write to the session's output directly, so
 * the runner must not trust it to stop.
 */
async function sessionAnswering(body: string): Promise<SshSandboxSession> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ssh-output-cap-"));
  const command = path.join(directory, "ssh");
  await fs.writeFile(command, `#!/bin/sh\n${body}\n`);
  await fs.chmod(command, 0o755);
  const session = { command, configPath: path.join(directory, "config"), host: "player-one-sandbox" };
  sessions.push(session);
  return session;
}

/** How a call ended, small enough to print when the test fails. */
async function outcome(run: Promise<{ code: number; stdout: Buffer; stderr: Buffer }>) {
  return await run.then(
    (result) => ({ code: result.code, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length }),
    (error: { code?: unknown; stream?: unknown }) => ({ rejected: error.code, stream: error.stream }),
  );
}

describe.skipIf(process.platform === "win32")("what the gateway holds from a sandbox command", () => {
  it.each([
    { stream: "stdout", body: "exec head -c 4194304 /dev/zero" },
    { stream: "stderr", body: "exec head -c 4194304 /dev/zero >&2" },
  ])("kills a command whose $stream passes its cap, and rejects", async ({ stream, body }) => {
    const session = await sessionAnswering(body);

    const ended = await outcome(
      runSshSandboxCommand({
        session,
        remoteCommand: "true",
        allowFailure: true,
        maxStdoutBytes: 1024 * 1024,
        maxStderrBytes: 1024 * 1024,
      }),
    );

    expect(ended).toEqual({ rejected: SANDBOX_OUTPUT_LIMIT_CODE, stream });
  });

  it("caps a command that names no cap of its own", async () => {
    const session = await sessionAnswering(`exec head -c ${SANDBOX_DEFAULT_MAX_STDOUT_BYTES + 1} /dev/zero`);

    expect(await outcome(runSshSandboxCommand({ session, remoteCommand: "true" }))).toEqual({
      rejected: SANDBOX_OUTPUT_LIMIT_CODE,
      stream: "stdout",
    });
  });

  it("returns output within the cap as before", async () => {
    const session = await sessionAnswering("printf 'hello'");

    const result = await runSshSandboxCommand({ session, remoteCommand: "true", maxStdoutBytes: 5 });

    expect(result).toMatchObject({ code: 0, stdout: Buffer.from("hello") });
  });

  it("does not read a client killed by a signal as success", async () => {
    const session = await sessionAnswering("printf 'partial'; kill -9 $$");

    const result = await runSshSandboxCommand({ session, remoteCommand: "true", allowFailure: true });

    expect(result.code).toBe(137);
  });
});
