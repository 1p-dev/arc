import type { Command } from "commander";
import { hasFlag } from "../argv.js";

const jsonModeSymbol = Symbol("player-one.cli.jsonMode");
const stdoutProtocolSymbol = Symbol("player-one.cli.stdoutProtocol");

type JsonMode = "output" | "parse-only";
type JsonModeCommand = Command & {
  [jsonModeSymbol]?: JsonMode;
  [stdoutProtocolSymbol]?: true;
};

function commandDefinesJsonOption(command: Command): boolean {
  return command.options.some((option) => option.long === "--json");
}

function getDeclaredCommandJsonMode(command: Command): JsonMode | null {
  for (let current: Command | null = command; current; current = current.parent ?? null) {
    const metadata = (current as JsonModeCommand)[jsonModeSymbol];
    if (metadata) {
      return metadata;
    }
    if (commandDefinesJsonOption(current)) {
      return "output";
    }
  }
  return null;
}

function commandSelectedJsonFlag(command: Command, argv: string[]): boolean {
  const commandWithGlobals = command as Command & {
    optsWithGlobals?: <T extends Record<string, unknown>>() => T;
  };
  if (typeof commandWithGlobals.optsWithGlobals === "function") {
    const resolved = commandWithGlobals.optsWithGlobals<Record<string, unknown>>().json;
    if (resolved === true) {
      return true;
    }
  }
  return hasFlag(argv, "--json");
}

export function setCommandJsonMode(command: Command, mode: JsonMode): Command {
  (command as JsonModeCommand)[jsonModeSymbol] = mode;
  return command;
}

export function getCommandJsonMode(command: Command, argv: string[] = process.argv): JsonMode | null {
  if (!commandSelectedJsonFlag(command, argv)) {
    return null;
  }
  return getDeclaredCommandJsonMode(command);
}

export function isCommandJsonOutputMode(command: Command, argv: string[] = process.argv): boolean {
  return getCommandJsonMode(command, argv) === "output";
}

/**
 * Declare that a command's stdout is a wire protocol (the ACP bridge speaks
 * JSON-RPC there, one frame per line), so everything else the CLI would print
 * on it -- banner, startup panels, logs -- goes to stderr. It marks the command
 * itself, not its subcommands: `acp client` is interactive and keeps stdout.
 */
export function setCommandStdoutProtocol(command: Command): Command {
  (command as JsonModeCommand)[stdoutProtocolSymbol] = true;
  return command;
}

export function isCommandStdoutProtocol(command: Command): boolean {
  return (command as JsonModeCommand)[stdoutProtocolSymbol] === true;
}
