/**
 * How to reach a machine: the command shape `machines get` hands back, and the
 * skill to load next. Pure.
 *
 * For a server the agent runs one command through `player-one-vault file`, so
 * the private key is written to an owner-only temporary file for the life of
 * that command and the agent never sees it.
 *
 * Nothing stored is written into a shell script. The script is a constant with
 * no quotes in it, and the port, the destination (`user@host`) and the
 * known_hosts folder and file reach it as arguments, each shell-quoted, so a value could
 * not break out of its word even if it came from a row that never passed the
 * boundary (`validate.ts`, and `row.ts` which reads every row back through it).
 * The agent adds its own remote command as one more argument.
 *
 * ssh itself is held to Player One's own settings, so the operator's
 * `~/.ssh/config` and `known_hosts` neither widen nor redirect a connection:
 * `-F none` ignores every config file (no `Host *` stanza, alias, ProxyCommand,
 * ProxyJump, ControlMaster, LocalCommand, `Match exec` or extra IdentityFile),
 * agent forwarding, other forwardings, a local command and a shared control
 * socket are off, and host keys are recorded in one file for the machine under
 * Player One's state directory (`known-hosts.ts`), the system-wide file ignored.
 * The script enters that folder and names the file `./<slug>`, since ssh splits
 * a path in that option on whitespace and expands `%` and `~` in it. `accept-new`
 * records a server's key on first contact and refuses a changed one afterwards.
 * Pinning a fingerprint the operator confirmed is phase 2.
 * `--` ends ssh's options before the destination whatever it holds.
 */

import type { MachineKnownHosts } from "./known-hosts.js";
import { machineSeatResource, type DamagedMachine, type MachineRecord, type SshAddress } from "./types.js";

/** One argument for a POSIX shell: single-quoted, with each single quote written as `'\''`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The text the agent puts after the command, as one argument quoted for the local shell. */
export const REMOTE_COMMAND_EXAMPLE = "'ls -la /srv'";

/**
 * What every ssh option in the script is, so a test and the docs read one list.
 * The known_hosts file is `./<slug>`, relative to the folder the script has
 * entered: ssh splits that option on whitespace and expands `%` and `~` in it,
 * so a state directory with a space or a `%` in its path must never be inside it.
 */
export const SSH_OPTIONS = [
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
] as const;

/**
 * The `sh -c` script: a constant. `$1` is the port, `$2` the destination, `$3`
 * the folder the host-key files are in and `$4` the machine's file in it; what
 * follows is the agent's remote command, handed to ssh whole.
 *
 * Before ssh runs, the folder is made, made owner-only every time (`umask`
 * covers only a folder it creates), entered, and the file is created if it is
 * missing. Any of those failing ends the script: with `accept-new`, a
 * known_hosts file ssh cannot write means every key is accepted without a trace,
 * so ssh is never started without one it can record in.
 */
export const SSH_SCRIPT = [
  "umask 077;",
  "port=$1; dest=$2; dir=$3; file=$4; shift 4;",
  'mkdir -p -- "$dir" && chmod 700 -- "$dir" && cd -- "$dir" && : >> "./$file" || exit 1;',
  `exec ssh ${SSH_OPTIONS.join(" ")} -- "$dest" "$@"`,
].join(" ");

/** The vault reference as the launcher reads it: any item id is written in braces. */
export function launcherRef(keyRef: string): string {
  return `vault:{${keyRef.slice("vault:".length)}}`;
}

/** The port, destination and known_hosts folder and file, each quoted: the arguments every ssh script here starts with. */
export function addressArguments(address: SshAddress, knownHosts: MachineKnownHosts): string[] {
  // The file is spliced into an ssh option, so it must be a slug: nothing ssh would split or expand.
  if (!/^[a-z0-9-]+$/.test(knownHosts.file)) {
    throw new Error("the known_hosts file is named for a machine's slug");
  }
  return [
    shellQuote(String(address.port)),
    shellQuote(`${address.user}@${address.host}`),
    shellQuote(knownHosts.dir),
    shellQuote(knownHosts.file),
  ];
}

/**
 * The command, ending before the remote command: the agent appends that as one
 * more argument. Every stored value is quoted for the shell.
 */
export function sshCommand(address: SshAddress, knownHosts: MachineKnownHosts): string {
  return [
    `player-one-vault file KEY_FILE=${shellQuote(launcherRef(address.keyRef))} --`,
    `sh -c ${shellQuote(SSH_SCRIPT)} sh`,
    ...addressArguments(address, knownHosts),
  ].join(" ");
}

export type MachineConnection =
  | { how: "local"; note: string; skill: string }
  | { how: "ssh"; command: string; appendRemoteCommand: string; notes: string[]; skill: string }
  | { how: "sidekick-exec"; node: string; notes: string[]; skill: string }
  | { how: "damaged"; note: string; skill: string };

function damagedConnection(machine: DamagedMachine): MachineConnection {
  return { how: "damaged", note: machine.damage, skill: "machines" };
}

export function connectionFor(machine: MachineRecord, options: { knownHosts?: MachineKnownHosts }): MachineConnection {
  if (machine.kind === "damaged") {
    return damagedConnection(machine);
  }
  if (machine.kind === "local") {
    return {
      how: "local",
      note: "This is the installation's own machine: run commands with exec, and start a harness the way acp-router says.",
      skill: "acp-router",
    };
  }
  if (machine.kind === "sidekick") {
    return {
      how: "sidekick-exec",
      node: machine.nodeId,
      notes: [
        `Run commands there with exec, host node and node ${machine.nodeId}, in that computer's own shell (PowerShell on Windows, the login shell on a Mac, bash on Linux).`,
        "A vault:{id} reference goes straight into the command or an env value: the computer puts the value in just before the command starts and hides it in the output. There is no player-one-vault there.",
        `Take a seat first and give it back after: lock, kind shared, resource ${machineSeatResource(machine.name)}.`,
      ],
      skill: "machines-sidekick",
    };
  }
  if (!options.knownHosts) {
    throw new Error("an ssh machine is connected with the file its host keys are kept in");
  }
  return {
    how: "ssh",
    command: sshCommand(machine.address, options.knownHosts),
    appendRemoteCommand: `Run it with exec after adding your remote command as ONE more argument, quoted for the local shell, for example ${REMOTE_COMMAND_EXAMPLE}. A single quote inside the command is written '\\''.`,
    notes: [
      "The key is written to a private temporary file for that one command and removed after; do not print or copy it.",
      "ssh ignores the operator's own ssh config and known_hosts here. The first connection records the server's key in Arc's file for this machine; a later change of key makes the command fail, and that is for the operator to look at.",
      `Take a seat first and give it back after: lock, kind shared, resource ${machineSeatResource(machine.name)}.`,
    ],
    skill: "machines",
  };
}
