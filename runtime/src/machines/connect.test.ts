/**
 * The command `machines get` hands back, run through real shells. Nothing a
 * row holds is written into a script: the port, the destination and the
 * known_hosts path are arguments, each shell-quoted. The tests run the command
 * with a stand-in launcher and a stand-in ssh that print what they receive,
 * for values that pass the boundary and for values that never could, and read
 * back the arguments ssh gets: each one whole, in its place, with `--` before
 * the destination, ssh held to its own settings, and the agent's remote
 * command running on the other side and never here.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findVaultCommandRefs } from "../vault/agent-exec-use.js";
import { connectionFor, REMOTE_COMMAND_EXAMPLE, shellQuote, SSH_OPTIONS, SSH_SCRIPT, sshCommand } from "./connect.js";
import type { MachineKnownHosts } from "./known-hosts.js";
import type { MachineRecord, SshAddress } from "./types.js";
import { readHost, readMachineAdd, readUser } from "./validate.js";

const SHELL_TESTS = process.platform !== "win32";

let scratch = "";
let knownHosts: MachineKnownHosts = { dir: "", file: "runner-host" };
let pwdFile = "";
let marker = "";
let env: NodeJS.ProcessEnv = {};

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "machines-connect-"));
  // A state folder with a space, a percent sign and a tilde in its path, which ssh would split and expand if the path were in an option.
  knownHosts = { dir: path.join(scratch, "my state %h %d ~", "machines", "known_hosts"), file: "runner-host" };
  pwdFile = path.join(scratch, "ssh-cwd");
  marker = path.join(scratch, "RAN-LOCALLY");
  // A stand-in ssh that prints each argument it receives on a line of its own, and notes the folder it was started in.
  const ssh = path.join(scratch, "ssh");
  fs.writeFileSync(
    ssh,
    ["#!/bin/sh", `pwd > '${pwdFile}'`, 'for a in "$@"; do printf "%s\\n" "$a"; done', ""].join("\n"),
  );
  fs.chmodSync(ssh, 0o755);
  // A stand-in launcher: `file NAME=ref -- command...` runs the command with NAME set to a key file path with a space in it.
  const launcher = path.join(scratch, "player-one-vault");
  fs.writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      '[ "$1" = file ] || exit 64',
      "shift",
      "assignment=$1; shift",
      '[ "$1" = -- ] || exit 65',
      "shift",
      "name=${assignment%%=*}",
      'export "$name=/run/user/key file"',
      'printf "ref=%s\\n" "${assignment#*=}"',
      'exec "$@"',
      "",
    ].join("\n"),
  );
  fs.chmodSync(launcher, 0o755);
  env = { ...process.env, PATH: `${scratch}${path.delimiter}${process.env.PATH ?? ""}` };
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ADDRESS: SshAddress = { host: "build.example.com", port: 2222, user: "deploy", keyRef: "vault:abc-123" };

/** The arguments ssh must receive: the pinned options, then the destination, then the agent's remote command. */
function expectedArgs(address: SshAddress, remote: string[]): string[] {
  return [
    "-F",
    "none",
    "-i",
    "/run/user/key file",
    "-p",
    String(address.port),
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ControlPath=none",
    "-o",
    "UserKnownHostsFile=./runner-host",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    "--",
    `${address.user}@${address.host}`,
    ...remote,
  ];
}

/** Runs the command as the agent would, with its remote command appended, and returns the stand-ins' output lines. */
function run(address: SshAddress, appended: string): { lines: string[]; status: number | null } {
  const result = spawnSync("sh", ["-c", `${sshCommand(address, knownHosts)} ${appended}`], { env, encoding: "utf8" });
  return { lines: result.stdout.split("\n").slice(0, -1), status: result.status };
}

describe("the command for a server", () => {
  it("runs through the vault launcher with the key in a file the launcher makes, and holds no stored value inside its script", () => {
    const command = sshCommand(ADDRESS, knownHosts);
    expect(command.startsWith("player-one-vault file KEY_FILE='vault:{abc-123}' -- sh -c '")).toBe(true);
    // The vault's own reader finds the one reference, so the launcher will prepare it.
    expect(findVaultCommandRefs(command)).toEqual(["abc-123"]);
    // The script is one constant, single-quote-free word: no host, user, port or path is in it.
    expect(SSH_SCRIPT).not.toContain("'");
    for (const value of ["deploy", "build.example.com", "2222", knownHosts.dir]) {
      expect(SSH_SCRIPT).not.toContain(value);
    }
    // The stored values follow it as quoted arguments.
    expect(command.endsWith(` sh '2222' 'deploy@build.example.com' ${shellQuote(knownHosts.dir)} 'runner-host'`)).toBe(
      true,
    );
  });

  it("pins every ssh option: no config file, no agent or other forwarding, no local command, no shared socket, its own known_hosts", () => {
    expect(SSH_OPTIONS).toEqual([
      "-F none",
      '-i "$KEY_FILE"',
      '-p "$port"',
      "-o BatchMode=yes",
      "-o IdentitiesOnly=yes",
      "-o ForwardAgent=no",
      "-o ClearAllForwardings=yes",
      "-o PermitLocalCommand=no",
      "-o ControlPath=none",
      '-o "UserKnownHostsFile=./$file"',
      "-o GlobalKnownHostsFile=/dev/null",
      "-o StrictHostKeyChecking=accept-new",
      "-o ConnectTimeout=15",
    ]);
    // `-F none` comes first, so no later option is read from a file; `--` ends the options before the destination.
    expect(SSH_SCRIPT).toContain("exec ssh -F none -i");
    expect(SSH_SCRIPT.lastIndexOf(" -- ")).toBeGreaterThan(SSH_SCRIPT.lastIndexOf(" -o "));
    expect(SSH_SCRIPT.endsWith(' -- "$dest" "$@"')).toBe(true);
    // Neither the operator's known_hosts nor the system's is named or left to default.
    expect(SSH_SCRIPT).not.toContain(".ssh");
    expect(SSH_SCRIPT).toContain("GlobalKnownHostsFile=/dev/null");
    // The folder is made, made owner-only every time, entered, and the file made, before ssh; a failure ends the script.
    expect(SSH_SCRIPT).toContain(
      'mkdir -p -- "$dir" && chmod 700 -- "$dir" && cd -- "$dir" && : >> "./$file" || exit 1;',
    );
    expect(SSH_SCRIPT.indexOf("|| exit 1")).toBeLessThan(SSH_SCRIPT.indexOf("exec ssh"));
    // The path of the state directory is never inside an ssh option.
    expect(SSH_SCRIPT).not.toMatch(/-o "?[A-Za-z]+=\$dir/);
  });

  it("gives get's connection for a server, this machine and a damaged record, with the skill to load next", () => {
    const server: MachineRecord = { name: "runner-host", kind: "ssh", address: ADDRESS, setup: [], notes: "" };
    const connection = connectionFor(server, { knownHosts });
    expect(connection).toMatchObject({ how: "ssh", command: sshCommand(ADDRESS, knownHosts), skill: "machines" });
    expect(JSON.stringify(connection)).toContain("lock, kind shared, resource machine:runner-host");
    expect(JSON.stringify(connection)).toContain("ONE more argument");
    expect(JSON.stringify(connection)).toContain(REMOTE_COMMAND_EXAMPLE);
    // The returned command ends before the remote command: no placeholder is left inside quotes.
    expect(JSON.stringify(connection)).not.toContain("<remote command>");
    expect(connectionFor({ name: "local", kind: "local", setup: [], notes: "" }, {})).toMatchObject({
      how: "local",
      skill: "acp-router",
    });
    const damaged = connectionFor(
      { name: "box", kind: "damaged", damage: "It is damaged.", rowid: 3, setup: [], notes: "" },
      {},
    );
    expect(damaged).toEqual({ how: "damaged", note: "It is damaged.", skill: "machines" });
    expect(JSON.stringify(damaged)).not.toContain("player-one-vault");
  });

  it.runIf(SHELL_TESTS)("hands ssh each argument whole, for hosts, users and ports that pass the boundary", () => {
    const hosts = [
      "build.example.com",
      "localhost",
      "a",
      "10.0.0.1",
      "192.168.100.200",
      "2001:db8::1",
      "::1",
      "::ffff:192.0.2.1",
      "xn--mnchen-3ya.example",
      "a-b.c-d.example",
      "UPPER.Example.COM",
      "[2001:db8::2]",
      "münchen.example",
    ];
    const users = ["deploy", "root", "_apt", "build.user", "ci-runner", "user_1", "A"];
    for (const [index, rawHost] of hosts.entries()) {
      const host = readHost(rawHost);
      const user = readUser(users[index % users.length]);
      expect(typeof host).toBe("string");
      expect(typeof user).toBe("string");
      const address: SshAddress = {
        host: host as string,
        user: user as string,
        port: [22, 2222, 65_535, 1][index % 4] ?? 22,
        keyRef: "vault:k-1",
      };
      const { lines, status } = run(address, "'uname -a'");
      expect(status).toBe(0);
      expect(lines).toEqual(["ref=vault:{k-1}", ...expectedArgs(address, ["uname -a"])]);
    }
  });

  it.runIf(SHELL_TESTS)("runs the example the note gives on the other side, as the last argument ssh receives", () => {
    const { lines, status } = run(ADDRESS, REMOTE_COMMAND_EXAMPLE);
    expect(status).toBe(0);
    expect(lines).toEqual(["ref=vault:{abc-123}", ...expectedArgs(ADDRESS, ["ls -la /srv"])]);
  });

  it.runIf(SHELL_TESTS)("keeps a remote command one argument, and never runs any of it here", () => {
    const remotes = [
      `echo 'a b'; touch ${marker}; ls | wc -l`,
      `cd /srv && make test 2>&1; touch ${marker}`,
      `echo "$HOME" \`touch ${marker}\` $(touch ${marker})`,
      `printf '%s\\n' it's; touch ${marker}`,
    ];
    for (const remote of remotes) {
      const { lines, status } = run(ADDRESS, shellQuote(remote));
      expect(status).toBe(0);
      expect(lines).toEqual(["ref=vault:{abc-123}", ...expectedArgs(ADDRESS, [remote])]);
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  describe.runIf(SHELL_TESTS)(
    "the known_hosts folder, in a state directory with a space, a percent sign and a tilde",
    () => {
      const stateRoot = () => path.join(scratch, "my state %h %d ~");
      const file = () => path.join(knownHosts.dir, knownHosts.file);

      beforeEach(() => {
        fs.rmSync(stateRoot(), { recursive: true, force: true });
        fs.rmSync(pwdFile, { force: true });
      });

      it("gives ssh a file named ./<slug> with nothing in it ssh would split or expand, and runs it from inside the folder", () => {
        const { lines, status } = run(ADDRESS, "'true'");
        expect(status).toBe(0);
        const option = lines.find((line) => line.startsWith("UserKnownHostsFile="));
        expect(option).toBe("UserKnownHostsFile=./runner-host");
        expect(option).not.toMatch(/[\s%~]/);
        // ssh starts in the folder, so ./runner-host is the machine's file there and nothing else.
        expect(fs.realpathSync(fs.readFileSync(pwdFile, "utf8").trim())).toBe(fs.realpathSync(knownHosts.dir));
        // The file the host key will be written to is there, in that folder, owner-only, and nothing sits beside it in a stray path.
        expect(fs.statSync(file()).isFile()).toBe(true);
        expect(fs.statSync(file()).mode & 0o077).toBe(0);
        expect(fs.readdirSync(stateRoot())).toEqual(["machines"]);
        expect(fs.readdirSync(knownHosts.dir)).toEqual(["runner-host"]);
      });

      it("makes the folder owner-only, and does it again when the folder was already there and open to others", () => {
        expect(run(ADDRESS, "'true'").status).toBe(0);
        expect(fs.statSync(knownHosts.dir).mode & 0o077).toBe(0);
        fs.chmodSync(knownHosts.dir, 0o755);
        expect(run(ADDRESS, "'true'").status).toBe(0);
        expect(fs.statSync(knownHosts.dir).mode & 0o777).toBe(0o700);
      });

      it("keeps what the file already holds", () => {
        fs.mkdirSync(knownHosts.dir, { recursive: true });
        fs.writeFileSync(file(), "build.example.com ssh-ed25519 AAAA\n");
        expect(run(ADDRESS, "'true'").status).toBe(0);
        expect(fs.readFileSync(file(), "utf8")).toBe("build.example.com ssh-ed25519 AAAA\n");
      });

      it("does not start ssh when the file cannot be kept: with accept-new, an unwritable file would take every key unrecorded", () => {
        // The machine's file is a folder, so nothing can be appended to it.
        fs.mkdirSync(file(), { recursive: true });
        const blockedFile = run(ADDRESS, "'true'");
        expect(blockedFile.status).not.toBe(0);
        expect(blockedFile.lines).toEqual(["ref=vault:{abc-123}"]); // the launcher ran, ssh did not
        // The folder is a file, so it cannot be made.
        fs.rmSync(stateRoot(), { recursive: true, force: true });
        fs.mkdirSync(path.dirname(knownHosts.dir), { recursive: true });
        fs.writeFileSync(knownHosts.dir, "not a folder");
        const blockedFolder = run(ADDRESS, "'true'");
        expect(blockedFolder.status).not.toBe(0);
        expect(blockedFolder.lines).toEqual(["ref=vault:{abc-123}"]);
      });

      it("refuses a file name that is not a slug, since it is spliced into an ssh option", () => {
        for (const name of ["a b", "a%h", "~root", "../x", "a/b", "A", "", "a;b"]) {
          expect(() => sshCommand(ADDRESS, { dir: knownHosts.dir, file: name }), name).toThrow(/slug/);
        }
      });
    },
  );

  it.runIf(SHELL_TESTS)(
    "quotes every stored value, so a row that never passed the boundary still cannot break out of its word",
    () => {
      const hostile: SshAddress = {
        host: `x'; touch ${marker}; echo '`,
        user: `$(touch ${marker})`,
        port: 22,
        keyRef: `vault:a}' ;touch ${marker};'`,
      };
      const { lines, status } = run(hostile, "'true'");
      expect(status).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      // The reference reached the launcher as one argument, and the destination reached ssh as one.
      expect(lines[0]).toBe(`ref=vault:{a}' ;touch ${marker};'}`);
      expect(lines).toContain(`${hostile.user}@${hostile.host}`);
      expect(lines.at(-1)).toBe("true");
    },
  );

  it("is never built from an add whose host, user, port or key would break out of a script", () => {
    const attempts: Array<Record<string, unknown>> = [
      { host: "-oProxyCommand=touch /tmp/pwned" },
      { host: "h; touch /tmp/pwned" },
      { host: "h$(touch /tmp/pwned)" },
      { host: "h' ; touch /tmp/pwned ; echo '" },
      { host: "root@h" },
      { user: "x'; touch /tmp/pwned; echo '" },
      { user: "$(touch /tmp/pwned)" },
      { user: "a@b" },
      { key_ref: "vault:k'; touch /tmp/pwned; echo '" },
      { key_ref: "vault:a}' ;evil;'" },
      { port: "22; touch /tmp/pwned" },
    ];
    for (const over of attempts) {
      const read = readMachineAdd({ name: "box", host: "h.example", user: "u", key_ref: "vault:k", ...over });
      expect("error" in read, JSON.stringify(over)).toBe(true);
    }
  });
});
