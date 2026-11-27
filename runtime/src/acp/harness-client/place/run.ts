/**
 * How a place runs one of Arc's short helpers over its transport (`computer-node-script.ts`): the place names the Node
 * and the folder, and the answer comes back as UTF-8 with every `\r\n` made `\n`, here and never in a caller.
 */

import { runComputerCommand, runComputerNodeScript } from "../computer-node-script.js";
import type { AcpTransport } from "../transport.js";
import type { PlaceCommand, PlaceRunOptions, PlaceRunResult } from "./types.js";

/** A run's answer as every place gives it: `\r\n` made `\n` (a Windows tool's lines), nothing else changed. */
export function placeAnswer(result: PlaceRunResult): PlaceRunResult {
  return result.answer.includes("\r\n") ? { ...result, answer: result.answer.replaceAll("\r\n", "\n") } : result;
}

/** Runs one of Arc's helpers over `transport`, with `node` for a script and `defaultCwd` when no folder is named. */
export async function runOverTransport(params: {
  transport: AcpTransport;
  node?: string;
  defaultCwd?: string;
  command: PlaceCommand;
  options: PlaceRunOptions;
}): Promise<PlaceRunResult> {
  const { transport, command, options } = params;
  const cwd = options.cwd ?? params.defaultCwd;
  const withCwd = cwd !== undefined ? { cwd } : {};
  if ("script" in command) {
    if (!params.node) {
      throw new Error("Running a Node helper script requires a Node executable path.");
    }
    return placeAnswer(
      await runComputerNodeScript({ transport, node: params.node, ...command, ...options, ...withCwd }),
    );
  }
  const [name, ...args] = command.argv;
  return placeAnswer(await runComputerCommand({ transport, command: name, args, ...options, ...withCwd }));
}
